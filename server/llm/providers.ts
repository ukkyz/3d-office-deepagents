// Provider catalog — the single data-driven list of model backends the office can use.
// Adding a provider means one entry here, nothing else.

export type ProviderId = "openai" | "openai-compatible" | "anthropic" | "google" | "ollama" | "custom";

/**
 * `openai-compatible` — plain `ChatOpenAI` with `configuration.baseURL` (works with
 * OpenRouter, Groq, DeepSeek, vLLM, LM Studio, Ollama /v1, LiteLLM, corporate gateways).
 * `init-chat-model` — `initChatModel("<prefix>:<model>")` after importing the provider package.
 */
export type ProviderAdapter = "openai-compatible" | "init-chat-model";

export type ProviderInfo = {
  id: ProviderId;
  label: string;
  adapter: ProviderAdapter;
  /** npm package loaded on demand by the init-chat-model adapter. */
  package?: string;
  /** Provider prefix understood by LangChain's `initChatModel`. */
  prefix?: string;
  needsBaseUrl: boolean;
  defaultBaseUrl?: string;
  defaultKeyEnv?: string;
  note: string;
};

export const PROVIDERS: ProviderInfo[] = [
  {
    id: "openai",
    label: "OpenAI",
    adapter: "init-chat-model",
    package: "@langchain/openai",
    prefix: "openai",
    needsBaseUrl: false,
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultKeyEnv: "OPENAI_API_KEY",
    note: "OpenAI native through LangChain (Responses API by default).",
  },
  {
    id: "openai-compatible",
    label: "OpenAI-compatible gateway",
    adapter: "openai-compatible",
    needsBaseUrl: true,
    defaultKeyEnv: "OPENAI_API_KEY",
    note: "Chat Completions only: OpenRouter, Groq, DeepSeek, vLLM, LM Studio, Ollama /v1, LiteLLM.",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    adapter: "init-chat-model",
    package: "@langchain/anthropic",
    prefix: "anthropic",
    needsBaseUrl: false,
    defaultKeyEnv: "ANTHROPIC_API_KEY",
    note: "Claude models natively.",
  },
  {
    id: "google",
    label: "Google Gemini",
    adapter: "init-chat-model",
    package: "@langchain/google-genai",
    prefix: "google-genai",
    needsBaseUrl: false,
    defaultKeyEnv: "GOOGLE_API_KEY",
    note: "Gemini through @langchain/google-genai (an optional package).",
  },
  {
    id: "ollama",
    label: "Ollama",
    adapter: "init-chat-model",
    package: "@langchain/ollama",
    prefix: "ollama",
    needsBaseUrl: false,
    defaultBaseUrl: "http://localhost:11434",
    defaultKeyEnv: "OLLAMA_API_KEY",
    note: "Local Ollama via @langchain/ollama; set any value for the key variable.",
  },
  {
    id: "custom",
    label: "Custom endpoint",
    adapter: "openai-compatible",
    needsBaseUrl: true,
    defaultKeyEnv: "CUSTOM_API_KEY",
    note: "Any OpenAI-compatible endpoint with its own headers.",
  },
];

export const PROVIDER_IDS: ProviderId[] = PROVIDERS.map((p) => p.id);
export const PROVIDER_BY_ID: Record<ProviderId, ProviderInfo> = Object.fromEntries(
  PROVIDERS.map((p) => [p.id, p]),
) as Record<ProviderId, ProviderInfo>;

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && (PROVIDER_IDS as string[]).includes(value);
}

export function providerOrThrow(id: ProviderId): ProviderInfo {
  const p = PROVIDER_BY_ID[id];
  if (!p) throw new Error(`unknown provider "${id}" — expected one of ${PROVIDER_IDS.join(", ")}`);
  return p;
}

/** Capabilities deepagents needs from a chat model. Shown in the UI next to each binding. */
export const REQUIRED_CAPABILITIES = ["tool-calling", "streaming"] as const;
