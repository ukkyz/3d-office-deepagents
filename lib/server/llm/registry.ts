// Per-agent model bindings: agent override → tier default → global default → DEEPAGENTS_MODEL.
import type { AgentConfig, Binding } from "../config/store";
import { AGENTS, type OfficeAgent } from "../org";
import { safeUrl } from "../redact";
import { getProviderAdapter } from "./adapters";
import { type AuthMode, isProviderId, PROVIDER_BY_ID, type ProviderId } from "./providers";
import { parseEndpointPolicy } from "./url-policy";

export type Env = Record<string, string | undefined>;
export type BindingSource = "agent" | "tier" | "default" | "env";

export type ResolvedBinding = {
  agentId: string;
  binding: Binding;
  /** Highest-priority layer that supplied the provider (or, failing that, anything). */
  source: BindingSource;
  authMode: AuthMode;
  /** Environment variable the key is read from when authMode === 'env' — never the key itself. */
  apiKeyEnv: string | null;
  credentialSource: string;
  configured: boolean;
  configurationNote: string | null;
  /** Safe suffix / auth hint so operators can tell credentials apart. Never the secret. */
  keyHint?: string;
};

export function defaultKeyEnv(provider: ProviderId): string {
  return PROVIDER_BY_ID[provider]?.defaultKeyEnv ?? "OPENAI_API_KEY";
}

/** "anthropic:claude-sonnet-4-5" or a bare model id (treated as native OpenAI). */
export function parseModelString(value: string): Binding | null {
  const raw = value.trim();
  if (!raw) return null;
  const [head, ...rest] = raw.split(":");
  if (rest.length > 0 && isProviderId(head)) {
    const binding: Binding = { provider: head, model: rest.join(":") };
    const baseUrl = PROVIDER_BY_ID[head].defaultBaseUrl;
    if (PROVIDER_BY_ID[head].needsBaseUrl && baseUrl) binding.baseUrl = baseUrl;
    return binding;
  }
  return { provider: "openai", model: raw };
}

function envBinding(env: Env): Binding | undefined {
  const value = env.DEEPAGENTS_MODEL;
  return value ? parseModelString(value) ?? undefined : undefined;
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/**
 * Layered merge, lowest priority first. The winning provider decides which layer's
 * provider-specific endpoint/auth/deployment/region fields apply: when a higher
 * layer switches provider, the lower layer's baseUrl, headers, authMode, apiKeyEnv,
 * Azure fields, and AWS fields belong to the *other* provider and are dropped.
 * Temperature, maxTokens, and fallback merge field-wise across layers.
 */
export function resolveBinding(
  agent: OfficeAgent,
  config: AgentConfig,
  env: Env = process.env,
): ResolvedBinding | null {
  const layers: [BindingSource, Binding | undefined][] = [
    ["env", envBinding(env)],
    ["default", config.default],
    ["tier", config.tiers?.[String(agent.tier) as "0" | "1" | "2"]],
    ["agent", config.agents?.[agent.id]],
  ];

  let providerSource: BindingSource | null = null;
  let anySource: BindingSource | null = null;
  let provider: ProviderId | undefined;

  for (const [source, layer] of layers) {
    if (!layer) continue;
    anySource = source;
    if (layer.provider) {
      providerSource = source;
      provider = layer.provider;
    }
  }

  const merged: Partial<Binding> = {};
  for (const [, layer] of layers) {
    if (!layer) continue;
    const sameProvider = !layer.provider || layer.provider === provider;
    if (sameProvider) {
      Object.assign(
        merged,
        stripUndefined({
          model: layer.model,
          preset: layer.preset,
          baseUrl: layer.baseUrl,
          authMode: layer.authMode,
          apiKeyEnv: layer.apiKeyEnv,
          headers: layer.headers,
          headerSecrets: layer.headerSecrets,
          responsesApi: layer.responsesApi,
          azureDeployment: layer.azureDeployment,
          azureInstanceName: layer.azureInstanceName,
          apiVersion: layer.apiVersion,
          awsRegion: layer.awsRegion,
          awsProfile: layer.awsProfile,
          awsApplicationInferenceProfile: layer.awsApplicationInferenceProfile,
        }),
      );
    }
    Object.assign(
      merged,
      stripUndefined({
        temperature: layer.temperature,
        maxTokens: layer.maxTokens,
        fallback: layer.fallback,
      }),
    );
  }

  if (provider) merged.provider = provider;
  if (!merged.provider || !merged.model) return null;

  const adapter = getProviderAdapter(merged.provider);
  const defaultedForCheck = adapter.applyServerDefaults(merged as Binding);
  const policy = parseEndpointPolicy(env);
  const creds = adapter.resolveCredentials(defaultedForCheck, env, policy);

  const resolved: ResolvedBinding = {
    agentId: agent.id,
    binding: merged as Binding,
    source: providerSource ?? anySource ?? "default",
    authMode: creds.authMode,
    apiKeyEnv: creds.apiKeyEnv,
    credentialSource: creds.credentialSource,
    configured: creds.configured,
    configurationNote: creds.configurationNote,
  };
  if (creds.keyHint) {
    resolved.keyHint = creds.keyHint;
  }
  return resolved;
}

export type AgentStatus = {
  id: string;
  name: string;
  role: string;
  tier: number;
  boss: string | null;
  provider: ProviderId | null;
  model: string | null;
  label: string;
  baseUrl: string | null;
  authMode: AuthMode | null;
  apiKeyEnv: string | null;
  credentialSource: string | null;
  temperature: number | null;
  maxTokens: number | null;
  keyHint: string | null;
  configured: boolean;
  configurationNote: string | null;
  source: BindingSource | null;
  hasOverride: boolean;
  fallbackLabel: string | null;
  fallbackConfigured: boolean | null;
};

export function agentStatus(
  agent: OfficeAgent,
  config: AgentConfig,
  env: Env = process.env,
): AgentStatus {
  const resolved = resolveBinding(agent, config, env);
  const b = resolved?.binding;
  let fallbackLabel: string | null = null;
  let fallbackConfigured: boolean | null = null;

  if (b?.fallback) {
    fallbackLabel = `${b.fallback.provider}/${b.fallback.model}`;
    const fbAdapter = getProviderAdapter(b.fallback.provider);
    const fbCreds = fbAdapter.resolveCredentials(
      fbAdapter.applyServerDefaults(b.fallback),
      env,
      parseEndpointPolicy(env),
    );
    fallbackConfigured = fbCreds.configured;
  }

  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    tier: agent.tier,
    boss: agent.boss,
    provider: b?.provider ?? null,
    model: b?.model ?? null,
    label: b ? `${b.provider}/${b.model}` : "unconfigured",
    baseUrl: safeUrl(b?.baseUrl) ?? null,
    authMode: resolved?.authMode ?? null,
    apiKeyEnv: resolved?.apiKeyEnv ?? null,
    credentialSource: resolved?.credentialSource ?? null,
    temperature: b?.temperature ?? null,
    maxTokens: b?.maxTokens ?? null,
    keyHint: resolved?.keyHint ?? null,
    configured: resolved?.configured ?? false,
    configurationNote: resolved?.configurationNote ?? null,
    source: resolved?.source ?? null,
    hasOverride: Boolean(config.agents?.[agent.id]),
    fallbackLabel,
    fallbackConfigured,
  };
}

export function allAgentStatuses(config: AgentConfig, env: Env = process.env): AgentStatus[] {
  return AGENTS.map((a) => agentStatus(a, config, env));
}

/** True when at least one agent has a usable binding — drives the Live AI switch. */
export function anyConfigured(statuses: AgentStatus[]): boolean {
  return statuses.some((s) => s.configured);
}
