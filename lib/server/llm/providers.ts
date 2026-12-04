// Single source of truth for LLM providers, authentication modes, capabilities,
// and tested OpenAI-compatible gateway presets.

export const AUTH_MODES = ["env", "none", "aws-chain"] as const;
export type AuthMode = (typeof AUTH_MODES)[number];

export type ProviderCapabilities = {
  toolCalling: boolean;
  structuredOutput: boolean;
  streaming: boolean;
  responsesApi: boolean;
  customBaseUrl: boolean;
  customHeaders: boolean;
  keylessLocal: boolean;
  awsCredentialChain: boolean;
};

export type ProviderInfo = {
  id:
    | "openai"
    | "openai-compatible"
    | "anthropic"
    | "google"
    | "ollama"
    | "custom"
    | "azure-openai"
    | "aws-bedrock";
  label: string;
  /** Adapter family: "openai-compatible" for Chat Completions gateways, "native-sdk" for vendor SDKs. */
  adapter: "openai-compatible" | "native-sdk";
  package: string;
  defaultKeyEnv: string | null;
  defaultAuthMode: AuthMode;
  supportedAuthModes: readonly AuthMode[];
  needsBaseUrl: boolean;
  defaultBaseUrl: string | null;
  supportsResponsesApi: boolean;
  exampleModel: string;
  providerFields: readonly string[];
  capabilities: ProviderCapabilities;
  note: string;
};

export type CompatiblePreset = {
  id: "openrouter" | "together" | "fireworks" | "groq" | "deepseek" | "cerebras";
  label: string;
  provider: "openai-compatible";
  baseUrl: string;
  apiKeyEnv: string;
  exampleModel: string;
  note: string;
};

/**
 * Tested OpenAI-compatible Chat Completions presets that support tool calling.
 * Non-OpenAI-compatible or non-tool-calling search APIs are intentionally excluded.
 */
export const COMPATIBLE_PRESETS: readonly CompatiblePreset[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKeyEnv: "OPENROUTER_API_KEY",
    exampleModel: "openai/gpt-4.1-mini",
    note: "OpenAI Chat Completions gateway with tool calling.",
  },
  {
    id: "together",
    label: "Together AI",
    provider: "openai-compatible",
    baseUrl: "https://api.together.xyz/v1",
    apiKeyEnv: "TOGETHER_API_KEY",
    exampleModel: "Qwen/Qwen2.5-72B-Instruct-Turbo",
    note: "OpenAI-compatible endpoint with function calling.",
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    provider: "openai-compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    apiKeyEnv: "FIREWORKS_API_KEY",
    exampleModel: "accounts/fireworks/models/llama-v3p3-70b-instruct",
    note: "OpenAI-compatible endpoint with tool calling.",
  },
  {
    id: "groq",
    label: "Groq",
    provider: "openai-compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    exampleModel: "llama-3.3-70b-versatile",
    note: "Low-latency OpenAI-compatible endpoint with tool calling.",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    exampleModel: "deepseek-chat",
    note: "OpenAI-compatible DeepSeek V3/R1 Chat Completions endpoint.",
  },
  {
    id: "cerebras",
    label: "Cerebras",
    provider: "openai-compatible",
    baseUrl: "https://api.cerebras.ai/v1",
    apiKeyEnv: "CEREBRAS_API_KEY",
    exampleModel: "llama-3.3-70b",
    note: "OpenAI-compatible Cerebras inference endpoint with tool calling.",
  },
];

export const PRESET_BY_ID: Record<string, CompatiblePreset> = Object.fromEntries(
  COMPATIBLE_PRESETS.map((p) => [p.id, p]),
);

export const PROVIDERS: readonly ProviderInfo[] = [
  {
    id: "openai",
    label: "OpenAI",
    adapter: "native-sdk",
    package: "@langchain/openai",
    defaultKeyEnv: "OPENAI_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env"],
    needsBaseUrl: false,
    defaultBaseUrl: "https://api.openai.com/v1",
    supportsResponsesApi: true,
    exampleModel: "gpt-4.1-mini",
    providerFields: ["responsesApi"],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: true,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: false,
      awsCredentialChain: false,
    },
    note: "Native @langchain/openai ChatOpenAI; supports OpenAI Responses API.",
  },
  {
    id: "openai-compatible",
    label: "OpenAI-Compatible Gateway",
    adapter: "openai-compatible",
    package: "@langchain/openai",
    defaultKeyEnv: "OPENAI_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env", "none"],
    needsBaseUrl: true,
    defaultBaseUrl: null,
    supportsResponsesApi: false,
    exampleModel: "deepseek-chat",
    providerFields: ["preset"],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: true,
      awsCredentialChain: false,
    },
    note: "Chat Completions (/v1/chat/completions) for OpenRouter, Together, Fireworks, Groq, DeepSeek, Cerebras, vLLM, or LiteLLM.",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    adapter: "native-sdk",
    package: "@langchain/anthropic",
    defaultKeyEnv: "ANTHROPIC_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env"],
    needsBaseUrl: false,
    defaultBaseUrl: "https://api.anthropic.com",
    supportsResponsesApi: false,
    exampleModel: "claude-sonnet-4-5",
    providerFields: [],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: false,
      awsCredentialChain: false,
    },
    note: "Native @langchain/anthropic ChatAnthropic (temperature 0..1).",
  },
  {
    id: "google",
    label: "Google Gemini",
    adapter: "native-sdk",
    package: "@langchain/google-genai",
    defaultKeyEnv: "GOOGLE_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env"],
    needsBaseUrl: false,
    defaultBaseUrl: "https://generativelanguage.googleapis.com",
    supportsResponsesApi: false,
    exampleModel: "gemini-2.5-pro",
    providerFields: ["apiVersion"],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: false,
      awsCredentialChain: false,
    },
    note: "Native @langchain/google-genai ChatGoogleGenerativeAI (maps maxTokens -> maxOutputTokens).",
  },
  {
    id: "ollama",
    label: "Ollama (Local / Remote)",
    adapter: "native-sdk",
    package: "@langchain/ollama",
    defaultKeyEnv: null,
    defaultAuthMode: "none",
    supportedAuthModes: ["none", "env"],
    needsBaseUrl: false,
    defaultBaseUrl: "http://localhost:11434",
    supportsResponsesApi: false,
    exampleModel: "qwen2.5-coder:32b",
    providerFields: [],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: true,
      awsCredentialChain: false,
    },
    note: "Native @langchain/ollama ChatOllama (maps maxTokens -> numPredict). Local HTTP requires DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true.",
  },
  {
    id: "custom",
    label: "Custom OpenAI-Compatible URL",
    adapter: "openai-compatible",
    package: "@langchain/openai",
    defaultKeyEnv: "CUSTOM_LLM_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env", "none"],
    needsBaseUrl: true,
    defaultBaseUrl: null,
    supportsResponsesApi: false,
    exampleModel: "my-company-model",
    providerFields: [],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: true,
      awsCredentialChain: false,
    },
    note: "Self-hosted or enterprise proxy speaking the OpenAI Chat Completions (/v1/chat/completions) protocol with tool calling. Arbitrary non-OpenAI-compatible schemas are not supported.",
  },
  {
    id: "azure-openai",
    label: "Azure OpenAI",
    adapter: "native-sdk",
    package: "@langchain/openai",
    defaultKeyEnv: "AZURE_OPENAI_API_KEY",
    defaultAuthMode: "env",
    supportedAuthModes: ["env"],
    needsBaseUrl: false,
    defaultBaseUrl: null,
    supportsResponsesApi: true,
    exampleModel: "gpt-4.1",
    providerFields: ["azureDeployment", "azureInstanceName", "apiVersion", "responsesApi"],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: true,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: false,
      awsCredentialChain: false,
    },
    note: "Native AzureChatOpenAI requiring azureDeployment, baseUrl or azureInstanceName, and apiVersion (default 2024-10-21).",
  },
  {
    id: "aws-bedrock",
    label: "AWS Bedrock Converse",
    adapter: "native-sdk",
    package: "@langchain/aws",
    defaultKeyEnv: null,
    defaultAuthMode: "aws-chain",
    supportedAuthModes: ["aws-chain", "env"],
    needsBaseUrl: false,
    defaultBaseUrl: null,
    supportsResponsesApi: false,
    exampleModel: "anthropic.claude-sonnet-4-5-20250929-v1:0",
    providerFields: ["awsRegion", "awsProfile", "awsApplicationInferenceProfile"],
    capabilities: {
      toolCalling: true,
      structuredOutput: true,
      streaming: true,
      responsesApi: false,
      customBaseUrl: true,
      customHeaders: true,
      keylessLocal: false,
      awsCredentialChain: true,
    },
    note: "Native @langchain/aws ChatBedrockConverse using AWS credential chain (env keys, IRSA/web identity, ECS/EC2 container role, or AWS profile) + awsRegion.",
  },
];

export type ProviderId = ProviderInfo["id"];

export const PROVIDER_BY_ID: Record<string, ProviderInfo> = Object.fromEntries(
  PROVIDERS.map((p) => [p.id, p]),
);

export const PROVIDER_IDS = PROVIDERS.map((p) => p.id);

export function isProviderId(value: string): value is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDER_BY_ID, value);
}

export function providerOrThrow(id: string): ProviderInfo {
  const info = PROVIDER_BY_ID[id];
  if (!info) throw new Error(`unknown provider "${id}"`);
  return info;
}

