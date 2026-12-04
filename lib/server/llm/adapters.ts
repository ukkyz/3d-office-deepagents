import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider as awsDefaultCredentialProvider } from "@aws-sdk/credential-provider-node";
import { ChatAnthropic } from "@langchain/anthropic";
import { ChatBedrockConverse } from "@langchain/aws";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { ChatOllama } from "@langchain/ollama";
import { AzureChatOpenAI, ChatOpenAI } from "@langchain/openai";

import { auditLiteralHeaders, redactSecrets } from "../redact";
import {
  type AuthMode,
  AUTH_MODES,
  PRESET_BY_ID,
  PROVIDER_BY_ID,
  type ProviderCapabilities,
  type ProviderId,
  type ProviderInfo,
} from "./providers";
import {
  createPolicyFetch,
  type DnsLookupFn,
  type EndpointPolicy,
  EndpointPolicyError,
  parseEndpointPolicy,
  validateEndpointUrlAndDns,
  validateEndpointUrlStatic,
} from "./url-policy";

export type EnvMap = Record<string, string | undefined>;

export type AdapterBindingInput = {
  provider: ProviderId;
  model: string;
  preset?: string;
  baseUrl?: string;
  authMode?: AuthMode;
  apiKeyEnv?: string;
  headers?: Record<string, string>;
  headerSecrets?: Record<string, string>;
  responsesApi?: boolean;
  temperature?: number;
  maxTokens?: number;
  azureDeployment?: string;
  azureInstanceName?: string;
  apiVersion?: string;
  awsRegion?: string;
  awsProfile?: string;
  awsApplicationInferenceProfile?: string;
};

export type CredentialResolution = {
  authMode: AuthMode;
  apiKeyEnv: string | null;
  apiKey: string | undefined;
  keyHint: string | null;
  credentialSource: string;
  configured: boolean;
  configurationNote: string | null;
  resolvedHeaderSecrets: Record<string, string>;
  /** Sensitive values that must be scrubbed from errors/traces and mixed into cache HMAC. */
  secretMaterial: string[];
  awsRegion?: string;
};

export type EndpointResolution = {
  effectiveUrl: string | undefined;
  isDefaultUrl: boolean;
};

export type AdapterBuildContext = {
  env?: EnvMap;
  policy?: EndpointPolicy;
  dnsLookup?: DnsLookupFn;
  baseFetch?: typeof fetch;
  timeoutMs?: number;
};

export type ProviderAdapterContract = {
  id: ProviderId;
  info: ProviderInfo;
  capabilities: ProviderCapabilities;
  effectiveAuthMode(binding: AdapterBindingInput): AuthMode;
  applyServerDefaults<T extends AdapterBindingInput>(binding: T): T;
  validateBinding(binding: AdapterBindingInput): string[];
  mapEndpoint(binding: AdapterBindingInput, env?: EnvMap): EndpointResolution;
  resolveCredentials(
    binding: AdapterBindingInput,
    env?: EnvMap,
    policy?: EndpointPolicy,
  ): CredentialResolution;
  buildModel(binding: AdapterBindingInput, ctx?: AdapterBuildContext): Promise<BaseChatModel>;
  sanitizeError(err: unknown, secrets: string[]): string;
};

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const AWS_REGION_RE = /^[a-z0-9-]{2,40}$/i;

export function formatKeyHint(secret: string | undefined): string | null {
  if (!secret || secret.length < 4) return null;
  return `…${secret.slice(-4)}`;
}

export function sanitizeAdapterError(err: unknown, secrets: string[]): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" — ");
  return redactSecrets(firstLines || "Provider error", secrets).slice(0, 360);
}

function effectiveAuthModeFor(info: ProviderInfo, binding: AdapterBindingInput): AuthMode {
  if (binding.authMode) return binding.authMode;
  if (info.id === "ollama") return binding.apiKeyEnv ? "env" : "none";
  if (info.id === "aws-bedrock") return binding.apiKeyEnv ? "env" : "aws-chain";
  return info.defaultAuthMode;
}

function effectiveBaseUrlFor(info: ProviderInfo, binding: AdapterBindingInput): string | undefined {
  if (binding.baseUrl) return binding.baseUrl;
  if (binding.preset && PRESET_BY_ID[binding.preset]) {
    return PRESET_BY_ID[binding.preset].baseUrl;
  }
  if (info.id === "azure-openai" && binding.azureInstanceName) {
    return `https://${binding.azureInstanceName}.openai.azure.com`;
  }
  return info.defaultBaseUrl ?? undefined;
}

function effectiveApiKeyEnvFor(info: ProviderInfo, binding: AdapterBindingInput): string | null {
  const mode = effectiveAuthModeFor(info, binding);
  if (mode !== "env") return null;
  if (binding.apiKeyEnv) return binding.apiKeyEnv;
  if (binding.preset && PRESET_BY_ID[binding.preset]) {
    return PRESET_BY_ID[binding.preset].apiKeyEnv;
  }
  if (info.id === "aws-bedrock") return "AWS_BEARER_TOKEN_BEDROCK";
  return info.defaultKeyEnv;
}

function resolveAwsRegion(binding: AdapterBindingInput, env: EnvMap): string | undefined {
  return (
    binding.awsRegion ||
    env.AWS_REGION ||
    env.AWS_DEFAULT_REGION ||
    env.BEDROCK_AWS_REGION ||
    undefined
  );
}

function detectAwsCredentialSource(
  binding: AdapterBindingInput,
  env: EnvMap,
): { ready: boolean; source: string; hint: string | null; secrets: string[] } {
  const secrets: string[] = [];
  const collectIfSet = (val: string | undefined) => {
    if (val && val.trim().length >= 4) secrets.push(val.trim());
  };

  collectIfSet(env.AWS_SECRET_ACCESS_KEY);
  collectIfSet(env.AWS_SESSION_TOKEN);
  collectIfSet(env.BEDROCK_AWS_SECRET_ACCESS_KEY);
  collectIfSet(env.AWS_BEARER_TOKEN_BEDROCK);

  const bedrockAccess = env.BEDROCK_AWS_ACCESS_KEY_ID?.trim();
  const bedrockSecret = env.BEDROCK_AWS_SECRET_ACCESS_KEY?.trim();
  if (bedrockAccess && bedrockSecret) {
    return {
      ready: true,
      source: "aws-env:BEDROCK_AWS_ACCESS_KEY_ID",
      hint: formatKeyHint(bedrockAccess),
      secrets: [...secrets, bedrockAccess],
    };
  }

  const accessKey = env.AWS_ACCESS_KEY_ID?.trim();
  const secretKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  if (accessKey && secretKey) {
    return {
      ready: true,
      source: "aws-env:AWS_ACCESS_KEY_ID",
      hint: formatKeyHint(accessKey),
      secrets: [...secrets, accessKey],
    };
  }

  const bearer = env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  if (bearer) {
    return {
      ready: true,
      source: "aws-env:AWS_BEARER_TOKEN_BEDROCK",
      hint: formatKeyHint(bearer),
      secrets,
    };
  }

  if (env.AWS_WEB_IDENTITY_TOKEN_FILE?.trim() && env.AWS_ROLE_ARN?.trim()) {
    return {
      ready: true,
      source: "aws-web-identity",
      hint: "IRSA/OIDC",
      secrets,
    };
  }

  if (
    env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI?.trim() ||
    env.AWS_CONTAINER_CREDENTIALS_FULL_URI?.trim()
  ) {
    return {
      ready: true,
      source: "aws-container-credentials",
      hint: "ECS/Pod",
      secrets,
    };
  }

  const profile = binding.awsProfile?.trim() || env.AWS_PROFILE?.trim();
  if (profile) {
    return {
      ready: true,
      source: `aws-profile:${profile}`,
      hint: `profile:${profile}`,
      secrets,
    };
  }

  if (env.AWS_EC2_METADATA_ENABLED === "true" || env.AWS_EC2_METADATA_ENABLED === "1") {
    return {
      ready: true,
      source: "aws-ec2-imds",
      hint: "IMDS",
      secrets,
    };
  }

  return {
    ready: false,
    source: "aws-chain",
    hint: null,
    secrets,
  };
}

export function validateBindingCommon(info: ProviderInfo, binding: AdapterBindingInput): string[] {
  const issues: string[] = [];

  if (!binding.model || !binding.model.trim()) {
    issues.push("model must not be empty");
  }

  if (binding.preset !== undefined) {
    if (info.id !== "openai-compatible") {
      issues.push(`preset "${binding.preset}" is only supported with provider "openai-compatible"`);
    } else if (!PRESET_BY_ID[binding.preset]) {
      issues.push(`unknown compatible preset "${binding.preset}"`);
    }
  }

  const authMode = effectiveAuthModeFor(info, binding);
  if (!AUTH_MODES.includes(authMode)) {
    issues.push(`invalid authMode "${String(authMode)}"`);
  } else if (!info.supportedAuthModes.includes(authMode)) {
    issues.push(
      `provider "${info.id}" does not support authMode "${authMode}" (supported: ${info.supportedAuthModes.join(", ")})`,
    );
  }

  if (authMode === "none" && binding.apiKeyEnv) {
    issues.push(
      `apiKeyEnv ("${binding.apiKeyEnv}") cannot be set when authMode is "none" — remove apiKeyEnv or set authMode to "env"`,
    );
  }

  if (binding.apiKeyEnv !== undefined && !ENV_VAR_NAME_RE.test(binding.apiKeyEnv)) {
    issues.push("apiKeyEnv must be an environment variable name (e.g. OPENAI_API_KEY), never a literal key");
  }

  if (authMode === "env") {
    const keyEnv = effectiveApiKeyEnvFor(info, binding);
    if (!keyEnv) {
      issues.push(`apiKeyEnv is required when authMode is "env" for provider "${info.id}"`);
    }
  }

  const effectiveUrl = effectiveBaseUrlFor(info, binding);
  if (info.needsBaseUrl && !effectiveUrl) {
    issues.push(`provider "${info.id}" requires baseUrl`);
  }

  // Provider-specific option gating — reject unsupported combinations explicitly.
  if (binding.responsesApi !== undefined && !info.supportsResponsesApi) {
    issues.push(`provider "${info.id}" does not support responsesApi`);
  }

  if (info.id === "azure-openai") {
    if (!binding.azureDeployment || !binding.azureDeployment.trim()) {
      issues.push('provider "azure-openai" requires azureDeployment');
    }
    if (!binding.baseUrl && !binding.azureInstanceName) {
      issues.push('provider "azure-openai" requires baseUrl or azureInstanceName');
    }
    if (binding.azureInstanceName && !/^[a-z0-9][a-z0-9-]{0,62}$/i.test(binding.azureInstanceName)) {
      issues.push("azureInstanceName must be a valid Azure resource name");
    }
  } else {
    if (binding.azureDeployment !== undefined) {
      issues.push(`azureDeployment is only supported for provider "azure-openai" (got "${info.id}")`);
    }
    if (binding.azureInstanceName !== undefined) {
      issues.push(`azureInstanceName is only supported for provider "azure-openai" (got "${info.id}")`);
    }
  }

  if (binding.apiVersion !== undefined && info.id !== "azure-openai" && info.id !== "google") {
    issues.push(`apiVersion is only supported for "azure-openai" and "google" (got "${info.id}")`);
  }

  if (info.id === "aws-bedrock") {
    if (binding.awsRegion !== undefined && !AWS_REGION_RE.test(binding.awsRegion)) {
      issues.push("awsRegion must be a valid AWS region identifier (e.g. us-east-1)");
    }
  } else {
    if (binding.awsRegion !== undefined) {
      issues.push(`awsRegion is only supported for provider "aws-bedrock" (got "${info.id}")`);
    }
    if (binding.awsProfile !== undefined) {
      issues.push(`awsProfile is only supported for provider "aws-bedrock" (got "${info.id}")`);
    }
    if (binding.awsApplicationInferenceProfile !== undefined) {
      issues.push(
        `awsApplicationInferenceProfile is only supported for provider "aws-bedrock" (got "${info.id}")`,
      );
    }
  }

  if (info.id === "anthropic" && binding.temperature !== undefined) {
    if (binding.temperature < 0 || binding.temperature > 1) {
      issues.push("Anthropic temperature must be between 0 and 1");
    }
  }

  // Literal header audit: forbid secret header names and secret-shaped values.
  for (const hIssue of auditLiteralHeaders(binding.headers)) {
    issues.push(hIssue.reason);
  }

  // Server-side secret header references: validate header names & env var names.
  if (binding.headerSecrets) {
    const literalLower = new Set(Object.keys(binding.headers ?? {}).map((k) => k.toLowerCase()));
    for (const [hName, envName] of Object.entries(binding.headerSecrets)) {
      if (!hName.trim() || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(hName.trim())) {
        issues.push(`headerSecrets contains invalid HTTP header name "${hName}"`);
      }
      if (!ENV_VAR_NAME_RE.test(envName)) {
        issues.push(
          `headerSecrets["${hName}"] must be an environment variable name (e.g. CUSTOM_HEADER_TOKEN), never a literal secret`,
        );
      }
      if (literalLower.has(hName.trim().toLowerCase())) {
        issues.push(`header "${hName}" cannot be specified in both headers and headerSecrets`);
      }
    }
  }

  // Static syntax & permanent blocklist check when baseUrl is explicitly provided:
  // (Allows local/private checks to depend on runtime operator policy while always
  // rejecting malformed URLs, bad schemes, embedded credentials, and metadata IPs.)
  if (binding.baseUrl !== undefined) {
    try {
      // Check against a permissive local/private policy here purely to catch syntax,
      // scheme, URL-embedded credentials, remote plain HTTP, and cloud metadata IPs.
      validateEndpointUrlStatic(binding.baseUrl, {
        allowLocal: true,
        allowPrivate: true,
        allowedHosts: new Set(),
        timeoutMs: 120_000,
        maxResponseBytes: 10 * 1024 * 1024,
        maxRedirects: 3,
      });
    } catch (err) {
      issues.push(err instanceof Error ? err.message : String(err));
    }
  }

  return issues;
}

function mergeOutboundHeaders(
  binding: AdapterBindingInput,
  resolvedHeaderSecrets: Record<string, string>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {
    ...(binding.headers ?? {}),
    ...resolvedHeaderSecrets,
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function createAdapter(
  info: ProviderInfo,
  buildImpl: (
    binding: AdapterBindingInput,
    creds: CredentialResolution,
    endpoint: EndpointResolution,
    policyFetch: typeof fetch,
    policy: EndpointPolicy,
    timeoutMs: number,
    env: EnvMap,
  ) => Promise<BaseChatModel>,
): ProviderAdapterContract {
  return {
    id: info.id,
    info,
    capabilities: info.capabilities,
    effectiveAuthMode: (binding) => effectiveAuthModeFor(info, binding),
    applyServerDefaults<T extends AdapterBindingInput>(binding: T): T {
      const next = { ...binding };
      if (next.preset && PRESET_BY_ID[next.preset]) {
        const preset = PRESET_BY_ID[next.preset];
        if (!next.baseUrl) next.baseUrl = preset.baseUrl;
        if (!next.apiKeyEnv && next.authMode !== "none") next.apiKeyEnv = preset.apiKeyEnv;
      }
      if (info.id === "azure-openai" && !next.apiVersion) {
        next.apiVersion = "2024-10-21";
      }
      return next;
    },
    validateBinding: (binding) => validateBindingCommon(info, binding),
    mapEndpoint(binding, env = process.env): EndpointResolution {
      if (info.id === "aws-bedrock") {
        if (binding.baseUrl) return { effectiveUrl: binding.baseUrl, isDefaultUrl: false };
        const region = resolveAwsRegion(binding, env);
        return {
          effectiveUrl: region ? `https://bedrock-runtime.${region}.amazonaws.com` : undefined,
          isDefaultUrl: true,
        };
      }
      const explicit = Boolean(binding.baseUrl || (binding.preset && PRESET_BY_ID[binding.preset]));
      return {
        effectiveUrl: effectiveBaseUrlFor(info, binding),
        isDefaultUrl: !explicit,
      };
    },
    resolveCredentials(
      binding,
      env = process.env,
      policy = parseEndpointPolicy(env),
    ): CredentialResolution {
      const authMode = effectiveAuthModeFor(info, binding);
      const apiKeyEnv = effectiveApiKeyEnvFor(info, binding);
      const secretMaterial: string[] = [];
      const resolvedHeaderSecrets: Record<string, string> = {};

      // Resolve server-side secret header references first.
      let missingHeaderSecretNote: string | null = null;
      if (binding.headerSecrets) {
        for (const [headerName, envVar] of Object.entries(binding.headerSecrets)) {
          const val = env[envVar]?.trim();
          if (!val) {
            missingHeaderSecretNote ??= `${envVar} (referenced by headerSecrets["${headerName}"]) is not set in the server environment`;
          } else {
            resolvedHeaderSecrets[headerName] = val;
            secretMaterial.push(val);
          }
        }
      }

      // Check outbound URL policy readiness for the resolved endpoint.
      const endpoint = this.mapEndpoint(binding, env);
      let urlPolicyNote: string | null = null;
      if (endpoint.effectiveUrl) {
        try {
          validateEndpointUrlStatic(endpoint.effectiveUrl, policy);
        } catch (err) {
          urlPolicyNote = err instanceof Error ? err.message : String(err);
        }
      } else if (info.needsBaseUrl) {
        urlPolicyNote = `provider "${info.id}" requires baseUrl`;
      }

      if (authMode === "aws-chain") {
        const awsRegion = resolveAwsRegion(binding, env);
        const awsCreds = detectAwsCredentialSource(binding, env);
        secretMaterial.push(...awsCreds.secrets);

        if (!awsRegion) {
          return {
            authMode,
            apiKeyEnv: null,
            apiKey: undefined,
            keyHint: awsCreds.hint,
            credentialSource: awsCreds.source,
            configured: false,
            configurationNote:
              "AWS region is not set (configure awsRegion on the binding or set AWS_REGION in the server environment)",
            resolvedHeaderSecrets,
            secretMaterial,
          };
        }

        if (!awsCreds.ready) {
          return {
            authMode,
            apiKeyEnv: null,
            apiKey: undefined,
            keyHint: null,
            credentialSource: "aws-chain",
            configured: false,
            configurationNote:
              "AWS credentials not detected in environment (set AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY, IRSA web identity, container role, or AWS_PROFILE)",
            resolvedHeaderSecrets,
            secretMaterial,
            awsRegion,
          };
        }

        const note = missingHeaderSecretNote ?? urlPolicyNote;
        return {
          authMode,
          apiKeyEnv: null,
          apiKey: undefined,
          keyHint: awsCreds.hint,
          credentialSource: awsCreds.source,
          configured: !note,
          configurationNote: note,
          resolvedHeaderSecrets,
          secretMaterial,
          awsRegion,
        };
      }

      if (authMode === "none") {
        const note = missingHeaderSecretNote ?? urlPolicyNote;
        return {
          authMode,
          apiKeyEnv: null,
          apiKey: undefined,
          keyHint: "keyless",
          credentialSource: "none",
          configured: !note,
          configurationNote: note,
          resolvedHeaderSecrets,
          secretMaterial,
        };
      }

      // Standard env-var API key authentication ("env")
      const rawKey = apiKeyEnv ? env[apiKeyEnv]?.trim() : undefined;
      if (rawKey) secretMaterial.push(rawKey);

      const awsRegion = info.id === "aws-bedrock" ? resolveAwsRegion(binding, env) : undefined;
      if (info.id === "aws-bedrock" && !awsRegion) {
        return {
          authMode,
          apiKeyEnv,
          apiKey: rawKey,
          keyHint: formatKeyHint(rawKey),
          credentialSource: apiKeyEnv ? `env:${apiKeyEnv}` : "env",
          configured: false,
          configurationNote:
            "AWS region is not set (configure awsRegion on the binding or set AWS_REGION in the server environment)",
          resolvedHeaderSecrets,
          secretMaterial,
        };
      }

      if (!rawKey) {
        return {
          authMode,
          apiKeyEnv,
          apiKey: undefined,
          keyHint: null,
          credentialSource: apiKeyEnv ? `env:${apiKeyEnv}` : "env",
          configured: false,
          configurationNote: `${apiKeyEnv ?? "apiKeyEnv"} is not set in the server environment`,
          resolvedHeaderSecrets,
          secretMaterial,
          awsRegion,
        };
      }

      const note = missingHeaderSecretNote ?? urlPolicyNote;
      return {
        authMode,
        apiKeyEnv,
        apiKey: rawKey,
        keyHint: formatKeyHint(rawKey),
        credentialSource: apiKeyEnv ? `env:${apiKeyEnv}` : "env",
        configured: !note,
        configurationNote: note,
        resolvedHeaderSecrets,
        secretMaterial,
        awsRegion,
      };
    },
    async buildModel(binding, ctx = {}): Promise<BaseChatModel> {
      const env = ctx.env ?? process.env;
      const policy = ctx.policy ?? parseEndpointPolicy(env);
      const defaulted = this.applyServerDefaults(binding);
      const validationIssues = this.validateBinding(defaulted);
      if (validationIssues.length > 0) {
        throw new Error(`Invalid ${info.id} binding: ${validationIssues.join("; ")}`);
      }

      const creds = this.resolveCredentials(defaulted, env, policy);
      const endpoint = this.mapEndpoint(defaulted, env);

      // Enforce static + DNS outbound URL policy before constructing or invoking any SDK client.
      if (endpoint.effectiveUrl) {
        await validateEndpointUrlAndDns(endpoint.effectiveUrl, policy, ctx.dnsLookup);
      }

      if (!creds.configured) {
        throw new Error(creds.configurationNote ?? `Provider "${info.id}" is not configured`);
      }

      const timeoutMs = ctx.timeoutMs ?? policy.timeoutMs;
      const policyFetch = createPolicyFetch({
        policy,
        dnsLookup: ctx.dnsLookup,
        baseFetch: ctx.baseFetch,
        timeoutMs,
        maxResponseBytes: policy.maxResponseBytes,
      });

      return buildImpl(defaulted, creds, endpoint, policyFetch, policy, timeoutMs, env);
    },
    sanitizeError: sanitizeAdapterError,
  };
}

function buildOpenAICompatModel(
  info: ProviderInfo,
  binding: AdapterBindingInput,
  creds: CredentialResolution,
  endpoint: EndpointResolution,
  policyFetch: typeof fetch,
  timeoutMs: number,
): BaseChatModel {
  const defaultHeaders = mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets);
  const useResponsesApi =
    info.supportsResponsesApi && binding.responsesApi !== undefined ? binding.responsesApi : false;

  return new ChatOpenAI({
    model: binding.model,
    // Keyless local OpenAI-compatible servers still expect a non-empty string in OpenAI's JS client constructor.
    apiKey: creds.authMode === "none" ? "keyless-local" : creds.apiKey,
    temperature: binding.temperature,
    maxTokens: binding.maxTokens,
    timeout: timeoutMs,
    maxRetries: 0,
    useResponsesApi,
    configuration: {
      ...(binding.baseUrl || endpoint.effectiveUrl ? { baseURL: endpoint.effectiveUrl } : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
      fetch: policyFetch,
    },
  });
}

const openaiAdapter = createAdapter(
  PROVIDER_BY_ID["openai"],
  async (binding, creds, endpoint, policyFetch, _policy, timeoutMs) =>
    buildOpenAICompatModel(PROVIDER_BY_ID["openai"], binding, creds, endpoint, policyFetch, timeoutMs),
);

const openaiCompatibleAdapter = createAdapter(
  PROVIDER_BY_ID["openai-compatible"],
  async (binding, creds, endpoint, policyFetch, _policy, timeoutMs) =>
    buildOpenAICompatModel(
      PROVIDER_BY_ID["openai-compatible"],
      binding,
      creds,
      endpoint,
      policyFetch,
      timeoutMs,
    ),
);

const customAdapter = createAdapter(
  PROVIDER_BY_ID["custom"],
  async (binding, creds, endpoint, policyFetch, _policy, timeoutMs) =>
    buildOpenAICompatModel(PROVIDER_BY_ID["custom"], binding, creds, endpoint, policyFetch, timeoutMs),
);

const azureOpenAIAdapter = createAdapter(
  PROVIDER_BY_ID["azure-openai"],
  async (binding, creds, _endpoint, policyFetch, _policy, timeoutMs) => {
    const defaultHeaders = mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets);
    const trimmedBase = binding.baseUrl ? binding.baseUrl.replace(/\/+$/, "") : undefined;
    const usesDeploymentBasePath = trimmedBase?.endsWith("/openai/deployments");

    return new AzureChatOpenAI({
      model: binding.model,
      azureOpenAIApiKey: creds.apiKey,
      azureOpenAIApiDeploymentName: binding.azureDeployment,
      azureOpenAIApiVersion: binding.apiVersion ?? "2024-10-21",
      ...(usesDeploymentBasePath
        ? { azureOpenAIBasePath: trimmedBase }
        : trimmedBase
          ? { azureOpenAIEndpoint: trimmedBase }
          : { azureOpenAIApiInstanceName: binding.azureInstanceName }),
      temperature: binding.temperature,
      maxTokens: binding.maxTokens,
      timeout: timeoutMs,
      maxRetries: 0,
      useResponsesApi: binding.responsesApi ?? false,
      configuration: {
        ...(defaultHeaders ? { defaultHeaders } : {}),
        fetch: policyFetch,
      },
    });
  },
);

const anthropicAdapter = createAdapter(
  PROVIDER_BY_ID["anthropic"],
  async (binding, creds, endpoint, policyFetch, _policy, timeoutMs) => {
    const defaultHeaders = mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets);
    return new ChatAnthropic({
      model: binding.model,
      anthropicApiKey: creds.apiKey,
      ...(binding.baseUrl ? { anthropicApiUrl: endpoint.effectiveUrl } : {}),
      temperature: binding.temperature,
      maxTokens: binding.maxTokens,
      maxRetries: 0,
      clientOptions: {
        ...(defaultHeaders ? { defaultHeaders } : {}),
        timeout: timeoutMs,
        fetch: policyFetch,
      },
    });
  },
);

const googleAdapter = createAdapter(
  PROVIDER_BY_ID["google"],
  async (binding, creds, endpoint) => {
    const customHeaders = mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets);
    return new ChatGoogleGenerativeAI({
      model: binding.model,
      apiKey: creds.apiKey,
      ...(binding.baseUrl ? { baseUrl: endpoint.effectiveUrl } : {}),
      ...(binding.apiVersion ? { apiVersion: binding.apiVersion } : {}),
      ...(customHeaders ? { customHeaders } : {}),
      temperature: binding.temperature,
      maxOutputTokens: binding.maxTokens,
      maxRetries: 0,
    });
  },
);

const ollamaAdapter = createAdapter(
  PROVIDER_BY_ID["ollama"],
  async (binding, creds, endpoint, policyFetch) => {
    const headers: Record<string, string> = {
      ...(mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets) ?? {}),
    };
    if (creds.authMode === "env" && creds.apiKey) {
      headers.Authorization = `Bearer ${creds.apiKey}`;
    }
    return new ChatOllama({
      model: binding.model,
      baseUrl: endpoint.effectiveUrl ?? "http://localhost:11434",
      ...(Object.keys(headers).length ? { headers } : {}),
      temperature: binding.temperature,
      numPredict: binding.maxTokens,
      maxRetries: 0,
      fetch: policyFetch,
    });
  },
);

const awsBedrockAdapter = createAdapter(
  PROVIDER_BY_ID["aws-bedrock"],
  async (binding, creds, endpoint, _policyFetch, _policy, _timeoutMs, env) => {
    const defaultHeaders = mergeOutboundHeaders(binding, creds.resolvedHeaderSecrets);
    const region = creds.awsRegion!;

    if (creds.authMode === "env" && creds.apiKey) {
      const client = binding.baseUrl
        ? new BedrockRuntimeClient({
            region,
            endpoint: endpoint.effectiveUrl,
            token: { token: creds.apiKey },
          })
        : undefined;
      return new ChatBedrockConverse({
        model: binding.model,
        region,
        bedrockBearerToken: creds.apiKey,
        ...(client ? { client } : {}),
        ...(binding.awsApplicationInferenceProfile
          ? { applicationInferenceProfile: binding.awsApplicationInferenceProfile }
          : {}),
        ...(defaultHeaders ? { defaultHeaders } : {}),
        temperature: binding.temperature,
        maxTokens: binding.maxTokens,
        maxRetries: 0,
      });
    }

    // Standard AWS credential chain (env vars, IRSA/OIDC, ECS/EC2 role, shared config profile).
    // When an isolated `env` map is supplied (e.g. in tests), resolve explicit keys from it first
    // before delegating to @aws-sdk/credential-provider-node's defaultProvider.
    const explicitAccess = env.BEDROCK_AWS_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim();
    const explicitSecret = env.BEDROCK_AWS_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim();
    const explicitSession = env.AWS_SESSION_TOKEN?.trim();

    const credentials =
      explicitAccess && explicitSecret
        ? {
            accessKeyId: explicitAccess,
            secretAccessKey: explicitSecret,
            ...(explicitSession ? { sessionToken: explicitSession } : {}),
          }
        : awsDefaultCredentialProvider(binding.awsProfile ? { profile: binding.awsProfile } : {});

    const client = new BedrockRuntimeClient({
      region,
      credentials,
      ...(binding.baseUrl ? { endpoint: endpoint.effectiveUrl } : {}),
    });

    return new ChatBedrockConverse({
      model: binding.model,
      region,
      client,
      ...(binding.awsApplicationInferenceProfile
        ? { applicationInferenceProfile: binding.awsApplicationInferenceProfile }
        : {}),
      ...(defaultHeaders ? { defaultHeaders } : {}),
      temperature: binding.temperature,
      maxTokens: binding.maxTokens,
      maxRetries: 0,
    });
  },
);

export const ADAPTERS: Record<ProviderId, ProviderAdapterContract> = {
  openai: openaiAdapter,
  "openai-compatible": openaiCompatibleAdapter,
  anthropic: anthropicAdapter,
  google: googleAdapter,
  ollama: ollamaAdapter,
  custom: customAdapter,
  "azure-openai": azureOpenAIAdapter,
  "aws-bedrock": awsBedrockAdapter,
};

export function getProviderAdapter(provider: ProviderId): ProviderAdapterContract {
  const adapter = ADAPTERS[provider];
  if (!adapter) {
    throw new Error(`Unsupported provider "${String(provider)}"`);
  }
  return adapter;
}

export { EndpointPolicyError, type DnsLookupFn };
