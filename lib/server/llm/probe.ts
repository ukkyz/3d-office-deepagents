// Connection test for one binding: one short completion plus a bindTools round trip.
// Deepagents needs tool-calling models, so a model that answers but cannot call tools
// is reported as ok with toolCalling:false. Every attempt is recorded as an AI trace.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { Binding } from "../config/store";
import { capJson, providerAuthHeaders, redactDeep, redactHeaders, safeUrl } from "../redact";
import { type DnsLookupFn, EndpointPolicyError, getProviderAdapter } from "./adapters";
import { buildModel } from "./factory";
import type { Env } from "./registry";
import { traceAiCall } from "./trace";
import { parseEndpointPolicy } from "./url-policy";

export type ProbeErrorCode =
  | "NOT_CONFIGURED"
  | "ENDPOINT_POLICY"
  | "INVALID_BINDING"
  | "AUTH_FAILED"
  | "RATE_LIMITED"
  | "TIMEOUT"
  | "TOOL_CALLING_UNSUPPORTED"
  | "PROVIDER_ERROR";

export type ProbeResult = {
  ok: boolean;
  provider: string;
  model: string;
  configured: boolean;
  toolCalling: boolean;
  latencyMs: number;
  error?: string;
  errorCode?: ProbeErrorCode;
  remediation?: string;
};

export type ProbeContext = {
  agentId?: string | null;
  scope?: string | null;
  ref?: string | null;
  kind?: string;
};

const ping = tool(async () => "pong", {
  name: "ping",
  description: "Return pong. Call this once to confirm tool calling works.",
  schema: z.object({ note: z.string().optional() }),
});

const DEFAULT_TIMEOUT_MS = 30_000;
const PROBE_PROMPT = "Call the ping tool once, then reply with the word pong.";

function requestHeaders(binding: Binding, hasAuth: boolean): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...providerAuthHeaders(binding.provider, hasAuth),
    ...redactHeaders(binding.headers ?? {}, binding.headerSecrets),
  };
}

function requestBody(binding: Binding): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: binding.model,
    messages: [{ role: "user", content: PROBE_PROMPT }],
    tools: [
      {
        type: "function",
        function: {
          name: "ping",
          description: "Return pong. Call this once to confirm tool calling works.",
          parameters: { type: "object", properties: { note: { type: "string" } } },
        },
      },
    ],
    temperature: binding.temperature ?? 0,
    stream: false,
  };
  if (binding.maxTokens) body.max_tokens = binding.maxTokens;
  if (binding.responsesApi) body.responsesApi = true;
  if (binding.azureDeployment) body.azureDeployment = binding.azureDeployment;
  if (binding.awsRegion) body.awsRegion = binding.awsRegion;
  return body;
}

function responseBody(answer: unknown, secrets: string[]): unknown {
  const message = answer as {
    content?: unknown;
    tool_calls?: unknown;
    usage_metadata?: unknown;
    response_metadata?: unknown;
  };
  return capJson(
    redactDeep(
      {
        content: message?.content ?? null,
        toolCalls: message?.tool_calls ?? [],
        usage:
          message?.usage_metadata ??
          (message?.response_metadata as { usage?: unknown } | undefined)?.usage ??
          null,
      },
      secrets,
    ),
  );
}

function tokenUsage(answer: unknown): {
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
} {
  const message = answer as {
    usage_metadata?: Record<string, number>;
    response_metadata?: { usage?: Record<string, number> };
  };
  const usage = message?.usage_metadata ?? message?.response_metadata?.usage;
  const prompt = usage?.input_tokens ?? usage?.prompt_tokens ?? null;
  const completion = usage?.output_tokens ?? usage?.completion_tokens ?? null;
  const total = usage?.total_tokens ?? (prompt !== null && completion !== null ? prompt + completion : null);
  return {
    promptTokens: typeof prompt === "number" ? prompt : null,
    completionTokens: typeof completion === "number" ? completion : null,
    totalTokens: typeof total === "number" ? total : null,
  };
}

function errorStatus(err: unknown): number | null {
  const candidate = err as { status?: unknown; response?: { status?: unknown }; cause?: { status?: unknown } };
  const status = candidate?.status ?? candidate?.response?.status ?? candidate?.cause?.status;
  return typeof status === "number" ? status : null;
}

function classifyProbeError(
  err: unknown,
  status: number | null,
  sanitized: string,
): { errorCode: ProbeErrorCode; remediation: string } {
  if (err instanceof EndpointPolicyError) {
    return {
      errorCode: "ENDPOINT_POLICY",
      remediation:
        err.code === "LOCAL_ENDPOINT_BLOCKED"
          ? "Set DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true on the server to allow local development endpoints."
          : err.code === "PRIVATE_ENDPOINT_BLOCKED"
            ? "Set DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true or add the host to DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS."
            : err.code === "TLS_REQUIRED"
              ? "Use an https:// URL for remote endpoints."
              : "Use a public HTTPS model endpoint; cloud metadata and reserved addresses are blocked.",
    };
  }
  if (status === 401 || status === 403 || /\b(401|403|unauthorized|forbidden|incorrect api key|invalid api key)\b/i.test(sanitized)) {
    return {
      errorCode: "AUTH_FAILED",
      remediation: "Verify the server environment variable referenced by apiKeyEnv / headerSecrets or AWS IAM permissions.",
    };
  }
  if (status === 429 || /\b(429|rate limit|quota)\b/i.test(sanitized)) {
    return {
      errorCode: "RATE_LIMITED",
      remediation: "Provider rate limit or quota reached; configure a fallback binding or check account quota.",
    };
  }
  if (/\b(timed out|no answer within|timeout|abort)\b/i.test(sanitized)) {
    return {
      errorCode: "TIMEOUT",
      remediation: "Endpoint timed out; verify network reachability, model load time, or increase DEEPAGENTS_ENDPOINT_TIMEOUT_MS.",
    };
  }
  if (/cannot bind tools/i.test(sanitized)) {
    return {
      errorCode: "TOOL_CALLING_UNSUPPORTED",
      remediation: "Choose a model and provider adapter that supports function/tool calling.",
    };
  }
  return {
    errorCode: "PROVIDER_ERROR",
    remediation: "Verify model ID, base URL, deployment/region settings, and provider status.",
  };
}

export async function probeBinding(
  binding: Binding,
  options: {
    env?: Env;
    timeoutMs?: number;
    context?: ProbeContext;
    dnsLookup?: DnsLookupFn;
    baseFetch?: typeof fetch;
  } = {},
): Promise<ProbeResult> {
  const env = options.env ?? process.env;
  const policy = parseEndpointPolicy(env);
  const adapter = getProviderAdapter(binding.provider);
  const defaulted = adapter.applyServerDefaults(binding);
  const validationIssues = adapter.validateBinding(defaulted);
  const endpoint = adapter.mapEndpoint(defaulted, env);
  const creds = adapter.resolveCredentials(defaulted, env, policy);

  const hasAuth = creds.authMode === "env" ? Boolean(creds.apiKey) : creds.authMode === "aws-chain" && creds.configured;

  const base: ProbeResult = {
    ok: false,
    provider: binding.provider,
    model: binding.model,
    configured: creds.configured && validationIssues.length === 0,
    toolCalling: false,
    latencyMs: 0,
  };

  const trace = {
    kind: options.context?.kind ?? "probe",
    agentId: options.context?.agentId ?? null,
    scope: options.context?.scope ?? null,
    ref: options.context?.ref ?? null,
    provider: binding.provider,
    model: binding.model,
    baseUrl: safeUrl(endpoint.effectiveUrl ?? binding.baseUrl) ?? null,
    requestHeaders: requestHeaders(defaulted, hasAuth),
    requestBody: requestBody(defaulted),
  };

  if (validationIssues.length > 0) {
    const error = adapter.sanitizeError(validationIssues.join("; "), creds.secretMaterial);
    const result: ProbeResult = {
      ...base,
      error,
      errorCode: "INVALID_BINDING",
      remediation: "Correct the unsupported or missing provider fields and retry.",
    };
    await traceAiCall({ ...trace, ok: false, latencyMs: 0, status: null, error });
    return result;
  }

  if (!creds.configured) {
    const note = creds.configurationNote ?? `${creds.apiKeyEnv ?? binding.provider} is not configured`;
    const isPolicyBlock = /Outbound URL blocked|HTTPS|disabled by policy/i.test(note);
    const error = adapter.sanitizeError(
      isPolicyBlock ? note : `${note} — export the credential on the server and retry`,
      creds.secretMaterial,
    );
    const result: ProbeResult = {
      ...base,
      error,
      errorCode: isPolicyBlock ? "ENDPOINT_POLICY" : "NOT_CONFIGURED",
      remediation: isPolicyBlock
        ? "Adjust the endpoint URL to HTTPS or enable the explicit operator policy env var for local/private hosts."
        : "Set the referenced credential variable on the server and retry.",
    };
    await traceAiCall({ ...trace, ok: false, latencyMs: 0, status: null, error });
    return result;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  try {
    const model = await buildModel(defaulted, {
      env,
      policy,
      dnsLookup: options.dnsLookup,
      baseFetch: options.baseFetch,
      timeoutMs,
    });
    if (!model.bindTools) {
      throw new Error("this model cannot bind tools — deepagents needs tool calling");
    }
    const toolModel = model.bindTools([ping]);
    const answer = await Promise.race([
      toolModel.invoke([{ role: "user", content: PROBE_PROMPT }]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    const latencyMs = Date.now() - started;
    const calls = (answer as { tool_calls?: unknown[] } | undefined)?.tool_calls;
    const toolCalling = Array.isArray(calls) && calls.length > 0;
    const result: ProbeResult = {
      ...base,
      ok: true,
      configured: true,
      latencyMs,
      toolCalling,
      ...(toolCalling
        ? {}
        : {
            remediation:
              "Model responded cleanly but did not invoke the test tool; DeepAgents delegation requires reliable tool calling.",
          }),
    };
    await traceAiCall({
      ...trace,
      ok: true,
      status: 200,
      latencyMs,
      responseBody: responseBody(answer, creds.secretMaterial),
      ...tokenUsage(answer),
    });
    return result;
  } catch (err) {
    const latencyMs = Date.now() - started;
    const status = errorStatus(err);
    const sanitized = adapter.sanitizeError(err, creds.secretMaterial);
    const classified = classifyProbeError(err, status, sanitized);
    const result: ProbeResult = {
      ...base,
      configured: true,
      latencyMs,
      error: sanitized,
      ...classified,
    };
    await traceAiCall({ ...trace, ok: false, status, latencyMs, error: sanitized });
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
