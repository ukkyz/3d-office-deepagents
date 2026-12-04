// SQLite schema for provider bindings, capability probes and the config audit trail.
// Keys never live here: only the name of the environment variable that holds them.
import { index, integer, primaryKey, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export type BindingScope = "default" | "tier" | "agent";

export type AuditSummary = {
  added: string[];
  changed: string[];
  removed: string[];
  source?: "file" | "example" | "empty";
  path?: string;
  warnings?: string[];
};

export type OfficeZone = {
  id: string;
  name: string;
  c: [number, number];
  door: "n" | "s";
  color: number;
};

export type OfficeAgentConfig = {
  id: string;
  name: string;
  role: string;
  tier: number;
  zone: string;
  boss: string | null;
  duty: string;
};

export type OfficeConfig = {
  zones: Record<string, OfficeZone>;
  agents: Record<string, OfficeAgentConfig>;
};

export type AuthModeValue = "env" | "none" | "aws-chain";

export type FallbackBindingConfig = {
  provider: string;
  model: string;
  preset?: string;
  baseUrl?: string;
  authMode?: AuthModeValue;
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

export const bindings = sqliteTable(
  "bindings",
  {
    scope: text("scope", { enum: ["default", "tier", "agent"] }).notNull(),
    ref: text("ref").notNull().default(""),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    preset: text("preset"),
    baseUrl: text("base_url"),
    authMode: text("auth_mode"),
    apiKeyEnv: text("api_key_env"),
    headers: text("headers", { mode: "json" }).$type<Record<string, string>>(),
    headerSecrets: text("header_secrets", { mode: "json" }).$type<Record<string, string>>(),
    responsesApi: integer("responses_api", { mode: "boolean" }),
    temperature: real("temperature"),
    maxTokens: integer("max_tokens"),
    azureDeployment: text("azure_deployment"),
    azureInstanceName: text("azure_instance_name"),
    apiVersion: text("api_version"),
    awsRegion: text("aws_region"),
    awsProfile: text("aws_profile"),
    awsApplicationInferenceProfile: text("aws_inference_profile"),
    fallback: text("fallback", { mode: "json" }).$type<FallbackBindingConfig>(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.scope, t.ref] }),
    index("bindings_scope_idx").on(t.scope),
  ],
);

export const probes = sqliteTable(
  "probes",
  {
    scope: text("scope", { enum: ["default", "tier", "agent"] }).notNull(),
    ref: text("ref").notNull().default(""),
    ok: integer("ok", { mode: "boolean" }).notNull(),
    toolCalling: integer("tool_calling", { mode: "boolean" }).notNull(),
    latencyMs: integer("latency_ms").notNull(),
    error: text("error"),
    checkedAt: integer("checked_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.scope, t.ref] })],
);

export const configAudit = sqliteTable("config_audit", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
  action: text("action", { enum: ["seed", "put", "import"] }).notNull(),
  summary: text("summary", { mode: "json" }).$type<AuditSummary>().notNull(),
  actor: text("actor").notNull().default("operator"),
});

// One row per outbound model call. Headers and bodies are stored with key material
// redacted; token counts come from the provider's usage payload.
export const aiTraces = sqliteTable("ai_traces", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  at: integer("at", { mode: "timestamp_ms" }).notNull(),
  kind: text("kind").notNull().default("probe"),
  agentId: text("agent_id"),
  scope: text("scope"),
  ref: text("ref"),
  provider: text("provider").notNull(),
  model: text("model").notNull(),
  baseUrl: text("base_url"),
  requestHeaders: text("request_headers", { mode: "json" }).$type<Record<string, string>>().notNull(),
  requestBody: text("request_body", { mode: "json" }).$type<unknown>().notNull(),
  responseBody: text("response_body", { mode: "json" }).$type<unknown>(),
  status: integer("status"),
  ok: integer("ok", { mode: "boolean" }).notNull(),
  latencyMs: integer("latency_ms").notNull(),
  promptTokens: integer("prompt_tokens"),
  completionTokens: integer("completion_tokens"),
  totalTokens: integer("total_tokens"),
  error: text("error"),
});

// Single-row document (id = 1) with the editable office layout and roster.
export const officeConfig = sqliteTable("office_config", {
  id: integer("id").primaryKey(),
  data: text("data", { mode: "json" }).$type<OfficeConfig>().notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});
