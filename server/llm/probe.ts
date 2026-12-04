// Connection test for one binding: one short completion plus a bindTools round trip.
// Deepagents needs tool-calling models, so a model that answers but cannot call tools
// is reported as ok with toolCalling:false. Every attempt is recorded as an AI trace.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { Binding } from "../config/store.js";
import { capJson, providerAuthHeaders, redactHeaders, safeUrl } from "../redact.js";
import { buildModel } from "./factory.js";
import { defaultKeyEnv } from "./registry.js";
import type { Env } from "./registry.js";
import { traceAiCall } from "./trace.js";

export type ProbeResult = {
  ok: boolean;
  provider: string;
  model: string;
  configured: boolean;
  toolCalling: boolean;
  latencyMs: number;
  error?: string;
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

function scrub(message: string, apiKey: string | undefined): string {
  if (!apiKey) return message;
  return message.split(apiKey).join("[redacted]");
}

function requestHeaders(binding: Binding, hasKey: boolean): Record<string, string> {
  return {
    accept: "application/json",
    "content-type": "application/json",
    ...providerAuthHeaders(binding.provider, hasKey),
    ...redactHeaders(binding.headers ?? {}),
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
  return body;
}

function responseBody(answer: unknown): unknown {
  const message = answer as { content?: unknown; tool_calls?: unknown; usage_metadata?: unknown; response_metadata?: unknown };
  return capJson({
    content: message?.content ?? null,
    toolCalls: message?.tool_calls ?? [],
    usage: message?.usage_metadata ?? (message?.response_metadata as { usage?: unknown } | undefined)?.usage ?? null,
  });
}

function tokenUsage(answer: unknown): { promptTokens: number | null; completionTokens: number | null; totalTokens: number | null } {
  const message = answer as { usage_metadata?: Record<string, number>; response_metadata?: { usage?: Record<string, number> } };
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

export async function probeBinding(
  binding: Binding,
  options: { env?: Env; timeoutMs?: number; context?: ProbeContext } = {},
): Promise<ProbeResult> {
  const env = options.env ?? process.env;
  const apiKeyEnv = binding.apiKeyEnv ?? defaultKeyEnv(binding.provider);
  const apiKey = (env[apiKeyEnv] ?? "").trim() || undefined;
  const base: ProbeResult = {
    ok: false,
    provider: binding.provider,
    model: binding.model,
    configured: Boolean(apiKey),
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
    baseUrl: safeUrl(binding.baseUrl) ?? null,
    requestHeaders: requestHeaders(binding, Boolean(apiKey)),
    requestBody: requestBody(binding),
  };
  if (!apiKey) {
    const result = { ...base, error: `${apiKeyEnv} is not set — export the key on the server and retry` };
    await traceAiCall({ ...trace, ok: false, latencyMs: 0, status: null, error: result.error });
    return result;
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  try {
    const model = await buildModel(binding, { apiKey });
    if (!model.bindTools) throw new Error("this model cannot bind tools — deepagents needs tool calling");
    const toolModel = model.bindTools([ping]);
    const answer = await Promise.race([
      toolModel.invoke([{ role: "user", content: PROBE_PROMPT }]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    const latencyMs = Date.now() - started;
    const calls = (answer as { tool_calls?: unknown[] } | undefined)?.tool_calls;
    const result = { ...base, ok: true, latencyMs, toolCalling: Array.isArray(calls) && calls.length > 0 };
    await traceAiCall({
      ...trace,
      ok: true,
      status: 200,
      latencyMs,
      responseBody: responseBody(answer),
      ...tokenUsage(answer),
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const latencyMs = Date.now() - started;
    const result = { ...base, latencyMs, error: scrub(message, apiKey) };
    await traceAiCall({ ...trace, ok: false, status: errorStatus(err), latencyMs, error: result.error });
    return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}