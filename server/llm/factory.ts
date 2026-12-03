// Builds (and caches) one chat model per distinct binding. Nothing in this file
// returns a key to a caller outside the server.
import { ChatOpenAI } from "@langchain/openai";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import type { Binding } from "../config/store.js";
import { providerOrThrow } from "./providers.js";

export type ModelSecrets = { apiKey?: string };

const ATTEMPTS = 2;
const TIMEOUT_MS = 120_000;
const cache = new Map<string, BaseChatModel>();

function cacheKey(binding: Binding, apiKey: string | undefined): string {
  const fingerprint = apiKey ? `key:${apiKey.length}:${apiKey.slice(-4)}` : "key:none";
  return JSON.stringify([binding.provider, binding.model, binding.baseUrl ?? "", binding.temperature ?? null,
    binding.maxTokens ?? null, binding.headers ?? null, binding.responsesApi ?? null, fingerprint]);
}

/**
 * OpenAI-compatible gateways and custom endpoints speak Chat Completions only, so
 * `useResponsesApi` stays off there; everything else goes through `initChatModel`.
 */
export async function buildModel(binding: Binding, secrets: ModelSecrets = {}): Promise<BaseChatModel> {
  const key = cacheKey(binding, secrets.apiKey);
  const hit = cache.get(key);
  if (hit) return hit;

  const info = providerOrThrow(binding.provider);
  const model =
    info.adapter === "openai-compatible"
      ? new ChatOpenAI({
          model: binding.model,
          apiKey: secrets.apiKey ?? "not-needed",
          temperature: binding.temperature ?? 0,
          maxTokens: binding.maxTokens,
          timeout: TIMEOUT_MS,
          maxRetries: ATTEMPTS,
          useResponsesApi: binding.responsesApi ?? false,
          configuration: {
            ...(binding.baseUrl ? { baseURL: binding.baseUrl } : {}),
            ...(binding.headers ? { defaultHeaders: binding.headers } : {}),
          },
        })
      : await initChatModelFor(binding, info.package, info.prefix, secrets.apiKey);

  cache.set(key, model);
  return model;
}

async function initChatModelFor(
  binding: Binding,
  pkg: string | undefined,
  prefix: string | undefined,
  apiKey: string | undefined,
): Promise<BaseChatModel> {
  if (!pkg || !prefix) throw new Error(`provider "${binding.provider}" has no LangChain initChatModel mapping`);
  try {
    await import(pkg);
  } catch {
    throw new Error(`provider "${binding.provider}" needs the optional package ${pkg} — install it with: npm install ${pkg}`);
  }
  const { initChatModel } = await import("langchain");
  const fields: Record<string, unknown> = { temperature: binding.temperature ?? 0 };
  if (apiKey) fields.apiKey = apiKey;
  if (binding.maxTokens) fields.maxTokens = binding.maxTokens;
  if (binding.baseUrl) fields.baseUrl = binding.baseUrl;
  if (binding.headers) fields.configuration = { defaultHeaders: binding.headers };
  return (await initChatModel(`${prefix}:${binding.model}`, fields as never)) as BaseChatModel;
}

/** Test hook: drop cached clients after a config change. */
export function clearModelCache(): void {
  cache.clear();
}
