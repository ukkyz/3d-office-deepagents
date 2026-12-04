// Builds (and caches) one chat model per distinct binding + credential set.
// Credentials stay server-side; cache keys use a per-process HMAC-SHA256 digest
// over full credential material so keys with matching length/suffix never collide.
import { createHmac, randomBytes } from "node:crypto";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  type AdapterBindingInput,
  type AdapterBuildContext,
  type EnvMap,
  getProviderAdapter,
} from "./adapters";
import { parseEndpointPolicy } from "./url-policy";

export type ModelBuildOptions = AdapterBuildContext & {
  /** Optional explicit API key override (legacy/direct callers). */
  apiKey?: string;
};

const CACHE_HMAC_SECRET = randomBytes(32);
const cache = new Map<string, BaseChatModel>();

function effectiveEnvWithOverride(
  binding: AdapterBindingInput,
  options: ModelBuildOptions,
): EnvMap {
  const baseEnv: EnvMap = options.env ?? process.env;
  if (options.apiKey === undefined) return baseEnv;
  const adapter = getProviderAdapter(binding.provider);
  const keyEnv = binding.apiKeyEnv ?? adapter.info.defaultKeyEnv ?? "__DIRECT_API_KEY__";
  return {
    ...baseEnv,
    [keyEnv]: options.apiKey,
  };
}

function stableRecordEntries(rec: Record<string, string> | undefined): [string, string][] {
  if (!rec) return [];
  return Object.entries(rec).sort(([a], [b]) => a.localeCompare(b));
}

/**
 * Computes a collision-resistant, non-reversible cache key incorporating every
 * binding parameter, endpoint policy setting, and full secret credential value.
 */
export function computeBindingCacheKey(
  binding: AdapterBindingInput,
  options: ModelBuildOptions = {},
): string {
  const adapter = getProviderAdapter(binding.provider);
  const defaulted = adapter.applyServerDefaults(binding);
  const env = effectiveEnvWithOverride(defaulted, options);
  const policy = options.policy ?? parseEndpointPolicy(env);
  const creds = adapter.resolveCredentials(defaulted, env, policy);
  const endpoint = adapter.mapEndpoint(defaulted, env);

  const hmac = createHmac("sha256", CACHE_HMAC_SECRET);
  hmac.update(
    JSON.stringify({
      provider: defaulted.provider,
      model: defaulted.model,
      preset: defaulted.preset ?? null,
      effectiveUrl: endpoint.effectiveUrl ?? null,
      authMode: creds.authMode,
      apiKeyEnv: creds.apiKeyEnv,
      apiKey: creds.apiKey ?? null,
      credentialSource: creds.credentialSource,
      secretMaterial: creds.secretMaterial,
      headers: stableRecordEntries(defaulted.headers),
      headerSecrets: stableRecordEntries(creds.resolvedHeaderSecrets),
      responsesApi: defaulted.responsesApi ?? null,
      temperature: defaulted.temperature ?? null,
      maxTokens: defaulted.maxTokens ?? null,
      azureDeployment: defaulted.azureDeployment ?? null,
      azureInstanceName: defaulted.azureInstanceName ?? null,
      apiVersion: defaulted.apiVersion ?? null,
      awsRegion: creds.awsRegion ?? defaulted.awsRegion ?? null,
      awsProfile: defaulted.awsProfile ?? null,
      awsApplicationInferenceProfile: defaulted.awsApplicationInferenceProfile ?? null,
      policy: {
        allowLocal: policy.allowLocal,
        allowPrivate: policy.allowPrivate,
        allowedHosts: [...policy.allowedHosts].sort(),
        timeoutMs: options.timeoutMs ?? policy.timeoutMs,
        maxResponseBytes: policy.maxResponseBytes,
      },
    }),
  );
  return `m:${defaulted.provider}:${hmac.digest("hex")}`;
}

export async function buildModel(
  binding: AdapterBindingInput,
  options: ModelBuildOptions = {},
): Promise<BaseChatModel> {
  const adapter = getProviderAdapter(binding.provider);
  const env = effectiveEnvWithOverride(binding, options);
  const useSharedCache = !options.baseFetch && !options.dnsLookup;
  const key = useSharedCache ? computeBindingCacheKey(binding, { ...options, env }) : "";

  if (useSharedCache) {
    const hit = cache.get(key);
    if (hit) return hit;
  }

  const bindingWithKeyEnv =
    options.apiKey !== undefined && !binding.apiKeyEnv && !adapter.info.defaultKeyEnv
      ? { ...binding, authMode: "env" as const, apiKeyEnv: "__DIRECT_API_KEY__" }
      : binding;

  const model = await adapter.buildModel(bindingWithKeyEnv, {
    env,
    policy: options.policy,
    dnsLookup: options.dnsLookup,
    baseFetch: options.baseFetch,
    timeoutMs: options.timeoutMs,
  });

  if (useSharedCache) {
    cache.set(key, model);
  }
  return model;
}

/** Drop cached clients (called automatically on saveConfig and in tests). */
export function clearModelCache(): void {
  cache.clear();
}

export function modelCacheSize(): number {
  return cache.size;
}
