// Per-agent model bindings: agent override → tier default → global default → DEEPAGENTS_MODEL.
import type { AgentConfig, Binding } from "../config/store";
import { AGENTS, type OfficeAgent } from "../org";
import { isProviderId, PROVIDER_BY_ID, type ProviderId } from "./providers";

export type Env = Record<string, string | undefined>;
export type BindingSource = "agent" | "tier" | "default" | "env";

export type ResolvedBinding = {
  agentId: string;
  binding: Binding;
  /** Highest-priority layer that supplied the provider (or, failing that, anything). */
  source: BindingSource;
  /** Environment variable the key is read from — never the key itself. */
  apiKeyEnv: string;
  configured: boolean;
  /** Last four characters of the key, so operators can tell keys apart. Never the key. */
  keyHint?: string;
};

export function defaultKeyEnv(provider: ProviderId): string {
  return PROVIDER_BY_ID[provider]?.defaultKeyEnv ?? "OPENAI_API_KEY";
}

/** "anthropic:claude-sonnet-4-6" or a bare model id (treated as native OpenAI). */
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

/**
 * Layered merge, lowest priority first. The provider decides which layer's endpoint
 * fields apply: when a higher layer switches provider, the lower layer's baseUrl,
 * headers and key variable describe the *other* provider and are dropped. Temperature
 * and token limits always merge field-wise, so an override may set only the voice.
 */
export function resolveBinding(agent: OfficeAgent, config: AgentConfig, env: Env = process.env): ResolvedBinding | null {
  const layers: [BindingSource, Binding | undefined][] = [
    ["env", envBinding(env)],
    ["default", config.default],
    ["tier", config.tiers?.[String(agent.tier) as "0" | "1" | "2"]],
    ["agent", config.agents?.[agent.id]],
  ];
  let providerSource: BindingSource | null = null;
  let anySource: BindingSource | null = null;
  for (const [source, layer] of layers) {
    if (!layer) continue;
    anySource = source;
    if (layer.provider) providerSource = source;
  }
  const merged: Partial<Binding> = {};
  let provider: ProviderId | undefined;
  for (const [, layer] of layers) if (layer?.provider) provider = layer.provider;
  for (const [, layer] of layers) {
    if (!layer) continue;
    const sameProvider = !layer.provider || layer.provider === provider;
    if (sameProvider) {
      const identity = stripUndefined({
        model: layer.model,
        baseUrl: layer.baseUrl,
        apiKeyEnv: layer.apiKeyEnv,
        headers: layer.headers,
        responsesApi: layer.responsesApi,
      });
      Object.assign(merged, identity);
    }
    Object.assign(merged, stripUndefined({ temperature: layer.temperature, maxTokens: layer.maxTokens, fallback: layer.fallback }));
  }
  if (provider) merged.provider = provider;
  if (!merged.provider || !merged.model) return null;

  const apiKeyEnv = merged.apiKeyEnv ?? defaultKeyEnv(merged.provider);
  const key = (env[apiKeyEnv] ?? "").trim();
  const resolved: ResolvedBinding = {
    agentId: agent.id,
    binding: merged as Binding,
    source: providerSource ?? anySource ?? "default",
    apiKeyEnv,
    configured: key.length > 0,
  };
  if (resolved.configured) resolved.keyHint = "…" + key.slice(-4);
  return resolved;
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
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
  apiKeyEnv: string | null;
  temperature: number | null;
  keyHint: string | null;
  configured: boolean;
  source: BindingSource | null;
};

export function agentStatus(agent: OfficeAgent, config: AgentConfig, env: Env = process.env): AgentStatus {
  const resolved = resolveBinding(agent, config, env);
  const b = resolved?.binding;
  return {
    id: agent.id,
    name: agent.name,
    role: agent.role,
    tier: agent.tier,
    boss: agent.boss,
    provider: b?.provider ?? null,
    model: b?.model ?? null,
    label: b ? `${b.provider}/${b.model}` : "unconfigured",
    baseUrl: b?.baseUrl ?? null,
    apiKeyEnv: resolved?.apiKeyEnv ?? null,
    temperature: b?.temperature ?? null,
    keyHint: resolved?.keyHint ?? null,
    configured: resolved?.configured ?? false,
    source: resolved?.source ?? null,
  };
}

export function allAgentStatuses(config: AgentConfig, env: Env = process.env): AgentStatus[] {
  return AGENTS.map((a) => agentStatus(a, config, env));
}

/** True when at least one agent has a usable binding — drives the Live AI switch. */
export function anyConfigured(statuses: AgentStatus[]): boolean {
  return statuses.some((s) => s.configured);
}
