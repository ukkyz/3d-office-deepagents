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

export const bindings = sqliteTable(
  "bindings",
  {
    scope: text("scope", { enum: ["default", "tier", "agent"] }).notNull(),
    ref: text("ref").notNull().default(""),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    baseUrl: text("base_url"),
    apiKeyEnv: text("api_key_env"),
    headers: text("headers", { mode: "json" }).$type<Record<string, string>>(),
    responsesApi: integer("responses_api", { mode: "boolean" }),
    temperature: real("temperature"),
    maxTokens: integer("max_tokens"),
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
