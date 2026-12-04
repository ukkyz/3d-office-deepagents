// Reads and writes provider bindings, probe results and the config audit trail.
// All multi-row changes happen in one transaction with their audit row.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentConfig, Binding, FallbackBinding } from "../config/store";
import { CONFIG_FILE, EXAMPLE_FILE, configDir, parseConfig } from "../config/store";
import { migrateLegacyBindingHeaders } from "../redact";
import type { Db } from "./client";
import {
  aiTraces,
  bindings,
  configAudit,
  officeConfig,
  probes,
  type AuditSummary,
  type BindingScope,
  type OfficeConfig,
} from "./schema";

export type ProbeRecord = {
  ok: boolean;
  toolCalling: boolean;
  latencyMs: number;
  error?: string;
};

export type StoredProbe = {
  scope: BindingScope;
  ref: string;
  ok: boolean;
  toolCalling: boolean;
  latencyMs: number;
  error: string | null;
  checkedAt: Date;
};

export type ReplaceOptions = {
  action?: "seed" | "put" | "import";
  actor?: string;
  summary?: Partial<AuditSummary>;
};

type BindingRow = typeof bindings.$inferInsert;

/** Stable key used by the API and the UI: default, tier:0, agent:aria. */
export function scopeKey(scope: string, ref: string): string {
  return scope === "default" ? "default" : `${scope}:${ref}`;
}

function rowFor(scope: BindingScope, ref: string, binding: Binding, now: Date): BindingRow {
  return {
    scope,
    ref,
    provider: binding.provider,
    model: binding.model,
    preset: binding.preset ?? null,
    baseUrl: binding.baseUrl ?? null,
    authMode: binding.authMode ?? null,
    apiKeyEnv: binding.apiKeyEnv ?? null,
    headers: binding.headers ?? null,
    headerSecrets: binding.headerSecrets ?? null,
    responsesApi: binding.responsesApi ?? null,
    temperature: binding.temperature ?? null,
    maxTokens: binding.maxTokens ?? null,
    azureDeployment: binding.azureDeployment ?? null,
    azureInstanceName: binding.azureInstanceName ?? null,
    apiVersion: binding.apiVersion ?? null,
    awsRegion: binding.awsRegion ?? null,
    awsProfile: binding.awsProfile ?? null,
    awsApplicationInferenceProfile: binding.awsApplicationInferenceProfile ?? null,
    fallback: binding.fallback ?? null,
    updatedAt: now,
  };
}

function rowsFor(config: AgentConfig, now: Date): BindingRow[] {
  const rows: BindingRow[] = [];
  if (config.default) rows.push(rowFor("default", "", config.default, now));
  for (const [ref, binding] of Object.entries(config.tiers ?? {})) {
    if (binding) rows.push(rowFor("tier", ref, binding, now));
  }
  for (const [ref, binding] of Object.entries(config.agents ?? {})) {
    rows.push(rowFor("agent", ref, binding, now));
  }
  return rows;
}

function sameBinding(a: BindingRow, b: BindingRow): boolean {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    (a.preset ?? null) === (b.preset ?? null) &&
    (a.baseUrl ?? null) === (b.baseUrl ?? null) &&
    (a.authMode ?? null) === (b.authMode ?? null) &&
    (a.apiKeyEnv ?? null) === (b.apiKeyEnv ?? null) &&
    JSON.stringify(a.headers ?? null) === JSON.stringify(b.headers ?? null) &&
    JSON.stringify(a.headerSecrets ?? null) === JSON.stringify(b.headerSecrets ?? null) &&
    (a.responsesApi ?? null) === (b.responsesApi ?? null) &&
    (a.temperature ?? null) === (b.temperature ?? null) &&
    (a.maxTokens ?? null) === (b.maxTokens ?? null) &&
    (a.azureDeployment ?? null) === (b.azureDeployment ?? null) &&
    (a.azureInstanceName ?? null) === (b.azureInstanceName ?? null) &&
    (a.apiVersion ?? null) === (b.apiVersion ?? null) &&
    (a.awsRegion ?? null) === (b.awsRegion ?? null) &&
    (a.awsProfile ?? null) === (b.awsProfile ?? null) &&
    (a.awsApplicationInferenceProfile ?? null) === (b.awsApplicationInferenceProfile ?? null) &&
    JSON.stringify(a.fallback ?? null) === JSON.stringify(b.fallback ?? null)
  );
}

function sanitizeFallbackOnRead(
  fb: Binding["fallback"] | null | undefined,
  label: string,
  env: Record<string, string | undefined>,
  warnings: string[],
): FallbackBinding | undefined {
  if (!fb) return undefined;
  const migrated = migrateLegacyBindingHeaders(fb.headers, fb.headerSecrets, `${label}.fallback`, env);
  warnings.push(...migrated.warnings);
  const out: Record<string, unknown> = { ...fb };
  if (migrated.headers) out.headers = migrated.headers;
  else delete out.headers;
  if (migrated.headerSecrets) out.headerSecrets = migrated.headerSecrets;
  else delete out.headerSecrets;
  return out as FallbackBinding;
}

export async function readBindingsWithWarnings(
  db: Db,
  env: Record<string, string | undefined> = process.env,
): Promise<{ config: AgentConfig; warnings: string[] }> {
  const rows = await db.select().from(bindings);
  const config: AgentConfig = {};
  const warnings: string[] = [];

  for (const row of rows) {
    const label = scopeKey(row.scope, row.ref);
    const binding: Binding = { provider: row.provider as Binding["provider"], model: row.model };
    if (row.preset !== null) binding.preset = row.preset as Binding["preset"];
    if (row.baseUrl !== null) binding.baseUrl = row.baseUrl;
    if (row.authMode !== null) binding.authMode = row.authMode as Binding["authMode"];
    if (row.apiKeyEnv !== null) binding.apiKeyEnv = row.apiKeyEnv;

    const migrated = migrateLegacyBindingHeaders(row.headers, row.headerSecrets, label, env);
    warnings.push(...migrated.warnings);
    if (migrated.headers) binding.headers = migrated.headers;
    if (migrated.headerSecrets) binding.headerSecrets = migrated.headerSecrets;

    if (row.responsesApi !== null) binding.responsesApi = row.responsesApi;
    if (row.temperature !== null) binding.temperature = row.temperature;
    if (row.maxTokens !== null) binding.maxTokens = row.maxTokens;
    if (row.azureDeployment !== null) binding.azureDeployment = row.azureDeployment;
    if (row.azureInstanceName !== null) binding.azureInstanceName = row.azureInstanceName;
    if (row.apiVersion !== null) binding.apiVersion = row.apiVersion;
    if (row.awsRegion !== null) binding.awsRegion = row.awsRegion;
    if (row.awsProfile !== null) binding.awsProfile = row.awsProfile;
    if (row.awsApplicationInferenceProfile !== null) {
      binding.awsApplicationInferenceProfile = row.awsApplicationInferenceProfile;
    }
    if (row.fallback !== null) {
      binding.fallback = sanitizeFallbackOnRead(
        row.fallback as Binding["fallback"],
        label,
        env,
        warnings,
      );
    }

    if (row.scope === "default") config.default = binding;
    else if (row.scope === "tier") (config.tiers ??= {})[row.ref as "0" | "1" | "2"] = binding;
    else (config.agents ??= {})[row.ref] = binding;
  }

  return { config, warnings };
}

export async function readBindings(
  db: Db,
  env: Record<string, string | undefined> = process.env,
): Promise<AgentConfig> {
  const { config } = await readBindingsWithWarnings(db, env);
  return config;
}

/**
 * In-place database migration helper for legacy pre-Phase-8 rows that stored
 * inline `${ENV_VAR}` placeholders or literal secret headers in `bindings.headers`.
 * Rewrites affected rows inside a transaction and records an audit summary without secrets.
 */
export async function migrateStoredSecretHeaders(
  db: Db,
  env: Record<string, string | undefined> = process.env,
): Promise<{ migratedScopes: string[]; warnings: string[] }> {
  const rows = await db.select().from(bindings);
  const migratedScopes: string[] = [];
  const warnings: string[] = [];
  const now = new Date();

  await db.transaction(async (tx) => {
    for (const row of rows) {
      const label = scopeKey(row.scope, row.ref);
      const top = migrateLegacyBindingHeaders(row.headers, row.headerSecrets, label, env);
      let nextFallback = row.fallback;
      let fbChanged = false;
      if (row.fallback?.headers) {
        const fbMig = migrateLegacyBindingHeaders(
          row.fallback.headers,
          row.fallback.headerSecrets,
          `${label}.fallback`,
          env,
        );
        if (fbMig.changed) {
          fbChanged = true;
          warnings.push(...fbMig.warnings);
          nextFallback = {
            ...row.fallback,
            headers: fbMig.headers,
            headerSecrets: fbMig.headerSecrets,
          };
          if (!nextFallback.headers) delete nextFallback.headers;
          if (!nextFallback.headerSecrets) delete nextFallback.headerSecrets;
        }
      }

      if (top.changed || fbChanged) {
        warnings.push(...top.warnings);
        migratedScopes.push(label);
        await tx
          .update(bindings)
          .set({
            headers: top.headers ?? null,
            headerSecrets: top.headerSecrets ?? null,
            fallback: nextFallback ?? null,
            updatedAt: now,
          })
          .where(and(eq(bindings.scope, row.scope), eq(bindings.ref, row.ref)));
      }
    }

    if (migratedScopes.length > 0) {
      await tx.insert(configAudit).values({
        at: now,
        action: "import",
        actor: "migration",
        summary: {
          added: [],
          changed: migratedScopes,
          removed: [],
          warnings,
        },
      });
    }
  });

  return { migratedScopes, warnings };
}

/** Replaces the whole binding set and records one audit row in the same transaction. */
export async function replaceBindings(db: Db, config: AgentConfig, options: ReplaceOptions = {}): Promise<void> {
  const now = new Date();
  const rows = rowsFor(config, now);
  const action = options.action ?? "put";
  const actor = options.actor ?? "operator";

  await db.transaction(async (tx) => {
    const existing = await tx.select().from(bindings);
    const before = new Map(existing.map((row) => [scopeKey(row.scope, row.ref), row]));
    const after = new Map(rows.map((row) => [scopeKey(row.scope, row.ref ?? ""), row]));
    const added: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];

    for (const [key, row] of after) {
      const previous = before.get(key);
      if (!previous) added.push(key);
      else if (!sameBinding(previous, row)) changed.push(key);
    }
    for (const key of before.keys()) if (!after.has(key)) removed.push(key);

    for (const key of removed) {
      const [scope, ref] = key === "default" ? ["default", ""] : [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
      await tx.delete(bindings).where(and(eq(bindings.scope, scope as BindingScope), eq(bindings.ref, ref)));
    }
    for (const row of rows) {
      await tx
        .insert(bindings)
        .values(row)
        .onConflictDoUpdate({
          target: [bindings.scope, bindings.ref],
          set: {
            provider: row.provider,
            model: row.model,
            preset: row.preset,
            baseUrl: row.baseUrl,
            authMode: row.authMode,
            apiKeyEnv: row.apiKeyEnv,
            headers: row.headers,
            headerSecrets: row.headerSecrets,
            responsesApi: row.responsesApi,
            temperature: row.temperature,
            maxTokens: row.maxTokens,
            azureDeployment: row.azureDeployment,
            azureInstanceName: row.azureInstanceName,
            apiVersion: row.apiVersion,
            awsRegion: row.awsRegion,
            awsProfile: row.awsProfile,
            awsApplicationInferenceProfile: row.awsApplicationInferenceProfile,
            fallback: row.fallback,
            updatedAt: now,
          },
        });
    }

    const summary: AuditSummary = { added, changed, removed, ...options.summary };
    await tx.insert(configAudit).values({ at: now, action, summary, actor });
  });
}

export async function latestAudit(db: Db): Promise<{ action: string; at: Date; actor: string; summary: AuditSummary } | null> {
  const rows = await db.select().from(configAudit).orderBy(desc(configAudit.id)).limit(1);
  const row = rows[0];
  return row ? { action: row.action, at: row.at, actor: row.actor, summary: row.summary } : null;
}

export async function recordProbe(db: Db, scope: BindingScope, ref: string, result: ProbeRecord): Promise<void> {
  const checkedAt = new Date();
  const values = {
    scope,
    ref,
    ok: result.ok,
    toolCalling: result.toolCalling,
    latencyMs: Math.round(result.latencyMs),
    error: result.error ?? null,
    checkedAt,
  };
  await db
    .insert(probes)
    .values(values)
    .onConflictDoUpdate({
      target: [probes.scope, probes.ref],
      set: {
        ok: values.ok,
        toolCalling: values.toolCalling,
        latencyMs: values.latencyMs,
        error: values.error,
        checkedAt,
      },
    });
}

export async function readProbes(db: Db): Promise<Record<string, StoredProbe>> {
  const rows = await db.select().from(probes);
  const result: Record<string, StoredProbe> = {};
  for (const row of rows) {
    result[scopeKey(row.scope, row.ref)] = {
      scope: row.scope,
      ref: row.ref,
      ok: row.ok,
      toolCalling: row.toolCalling,
      latencyMs: row.latencyMs,
      error: row.error,
      checkedAt: row.checkedAt,
    };
  }
  return result;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function migrateRawJsonConfig(
  raw: unknown,
  env: Record<string, string | undefined>,
  warnings: string[],
): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };

  const migEntry = (entry: unknown, label: string): unknown => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
    const item = { ...(entry as Record<string, unknown>) };
    if (item.headers && typeof item.headers === "object" && !Array.isArray(item.headers)) {
      const mig = migrateLegacyBindingHeaders(
        item.headers as Record<string, string>,
        (item.headerSecrets as Record<string, string> | undefined) ?? undefined,
        label,
        env,
      );
      if (mig.changed) {
        warnings.push(...mig.warnings);
        if (mig.headers) item.headers = mig.headers;
        else delete item.headers;
        if (mig.headerSecrets) item.headerSecrets = mig.headerSecrets;
      }
    }
    if (item.fallback) item.fallback = migEntry(item.fallback, `${label}.fallback`);
    return item;
  };

  if (obj.default) obj.default = migEntry(obj.default, "default");
  if (obj.tiers && typeof obj.tiers === "object" && !Array.isArray(obj.tiers)) {
    const nextTiers: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.tiers as Record<string, unknown>)) {
      nextTiers[k] = migEntry(v, `tiers.${k}`);
    }
    obj.tiers = nextTiers;
  }
  if (obj.agents && typeof obj.agents === "object" && !Array.isArray(obj.agents)) {
    const nextAgents: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj.agents as Record<string, unknown>)) {
      nextAgents[k] = migEntry(v, `agents.${k}`);
    }
    obj.agents = nextAgents;
  }
  return obj;
}

/**
 * First boot with an empty database imports operator state from config/agents.json,
 * falling back to the committed example. A seed/import audit row makes this one-shot,
 * even when the imported config has no bindings.
 */
export async function seedIfEmpty(
  db: Db,
  options: { dir?: string; actor?: string; env?: Record<string, string | undefined> } = {},
): Promise<void> {
  const count = await db.select({ n: sql<number>`count(*)` }).from(bindings);
  if (Number(count[0]?.n ?? 0) > 0) return;
  const prior = await db
    .select({ id: configAudit.id })
    .from(configAudit)
    .where(inArray(configAudit.action, ["seed", "import"]))
    .limit(1);
  if (prior.length > 0) return;

  const env = options.env ?? process.env;
  const dir = options.dir ?? configDir();
  const wanted = join(/* turbopackIgnore: true */ dir, CONFIG_FILE);
  const example = join(/* turbopackIgnore: true */ dir, EXAMPLE_FILE);
  let config: AgentConfig = {};
  let source: "file" | "example" | "empty" = "empty";
  let path = wanted;
  let action: "seed" | "import" = "seed";
  const warnings: string[] = [];

  if (existsSync(/* turbopackIgnore: true */ wanted)) {
    try {
      const raw = JSON.parse(readFileSync(/* turbopackIgnore: true */ wanted, "utf8"));
      config = parseConfig(migrateRawJsonConfig(raw, env, warnings));
      source = "file";
      action = "import";
      path = wanted;
    } catch (err) {
      warnings.push(`${wanted} is unusable (${message(err)}); trying the example file`);
    }
  }
  if (source === "empty" && existsSync(/* turbopackIgnore: true */ example)) {
    try {
      const raw = JSON.parse(readFileSync(/* turbopackIgnore: true */ example, "utf8"));
      config = parseConfig(migrateRawJsonConfig(raw, env, warnings));
      source = "example";
      action = "seed";
      path = example;
    } catch (err) {
      warnings.push(`${example} is unusable (${message(err)}); starting empty`);
    }
  }

  await replaceBindings(db, config, {
    action,
    actor: options.actor ?? "system",
    summary: { source, path, warnings },
  });
}

export type AiTrace = typeof aiTraces.$inferSelect;

export type TraceInput = {
  kind: string;
  agentId?: string | null;
  scope?: string | null;
  ref?: string | null;
  provider: string;
  model: string;
  baseUrl?: string | null;
  requestHeaders: Record<string, string>;
  requestBody: unknown;
  responseBody?: unknown;
  status?: number | null;
  ok: boolean;
  latencyMs: number;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  error?: string | null;
};

export async function recordTrace(db: Db, trace: TraceInput): Promise<void> {
  await db.insert(aiTraces).values({
    at: new Date(),
    kind: trace.kind,
    agentId: trace.agentId ?? null,
    scope: trace.scope ?? null,
    ref: trace.ref ?? null,
    provider: trace.provider,
    model: trace.model,
    baseUrl: trace.baseUrl ?? null,
    requestHeaders: trace.requestHeaders,
    requestBody: trace.requestBody,
    responseBody: trace.responseBody ?? null,
    status: trace.status ?? null,
    ok: trace.ok,
    latencyMs: Math.round(trace.latencyMs),
    promptTokens: trace.promptTokens ?? null,
    completionTokens: trace.completionTokens ?? null,
    totalTokens: trace.totalTokens ?? null,
    error: trace.error ?? null,
  });
}

export async function listTraces(db: Db, limit = 100): Promise<AiTrace[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 100, 1), 500);
  return db.select().from(aiTraces).orderBy(desc(aiTraces.id)).limit(safeLimit);
}

export async function getTrace(db: Db, id: number): Promise<AiTrace | null> {
  const rows = await db.select().from(aiTraces).where(eq(aiTraces.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function clearTraces(db: Db): Promise<void> {
  await db.delete(aiTraces);
}

export async function readOfficeConfig(db: Db): Promise<OfficeConfig | null> {
  const rows = await db.select().from(officeConfig).where(eq(officeConfig.id, 1)).limit(1);
  return rows[0]?.data ?? null;
}

export async function writeOfficeConfig(db: Db, config: OfficeConfig): Promise<void> {
  const updatedAt = new Date();
  await db
    .insert(officeConfig)
    .values({ id: 1, data: config, updatedAt })
    .onConflictDoUpdate({ target: officeConfig.id, set: { data: config, updatedAt } });
}

export async function clearOfficeConfig(db: Db): Promise<void> {
  await db.delete(officeConfig).where(eq(officeConfig.id, 1));
}
