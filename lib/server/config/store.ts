// Provider bindings live in SQLite. config/agents.json is seed/import material only
// (git-ignored operator state); config/agents.example.json is the committed template.
import { resolve } from "node:path";
import { z } from "zod";
import { AGENT_BY_ID } from "../org";
import { displayDatabaseUrl, openDb, type Db } from "../db/client";
import { latestAudit, readBindingsWithWarnings, replaceBindings, seedIfEmpty } from "../db/repository";
import { getProviderAdapter } from "../llm/adapters";
import { clearModelCache } from "../llm/factory";
import { AUTH_MODES, COMPATIBLE_PRESETS, PROVIDER_IDS, type AuthMode, type ProviderId } from "../llm/providers";
import { EndpointPolicyError, parseEndpointPolicy, validateEndpointUrlStatic } from "../llm/url-policy";
import { migrateLegacyBindingHeaders, safeUrl } from "../redact";

export const CONFIG_FILE = "agents.json";
export const EXAMPLE_FILE = "agents.example.json";
export const TIER_KEYS = ["0", "1", "2"] as const;

const PRESET_IDS = COMPATIBLE_PRESETS.map((p) => p.id) as [
  (typeof COMPATIBLE_PRESETS)[number]["id"],
  ...(typeof COMPATIBLE_PRESETS)[number]["id"][],
];

const ENV_VAR_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

const rawBindingObjectSchema = z
  .object({
    provider: z.enum(PROVIDER_IDS as [ProviderId, ...ProviderId[]]),
    model: z.string().trim().min(1).max(200),
    preset: z.enum(PRESET_IDS).optional(),
    baseUrl: z.string().url().optional(),
    authMode: z.enum(AUTH_MODES as readonly [AuthMode, ...AuthMode[]]).optional(),
    apiKeyEnv: z
      .string()
      .regex(ENV_VAR_REGEX, "apiKeyEnv must be an environment variable name")
      .optional(),
    temperature: z.coerce.number().min(0).max(2).optional(),
    maxTokens: z.coerce.number().int().min(1).max(400_000).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    headerSecrets: z
      .record(
        z.string().min(1),
        z.string().regex(ENV_VAR_REGEX, "headerSecrets values must be environment variable names"),
      )
      .optional(),
    responsesApi: z.boolean().optional(),
    azureDeployment: z.string().trim().min(1).max(200).optional(),
    azureInstanceName: z.string().trim().min(1).max(100).optional(),
    apiVersion: z.string().trim().min(1).max(64).optional(),
    awsRegion: z.string().trim().min(2).max(40).optional(),
    awsProfile: z.string().trim().min(1).max(128).optional(),
    awsApplicationInferenceProfile: z.string().trim().min(1).max(512).optional(),
  })
  .strict();

function refineBindingWithAdapter(b: z.infer<typeof rawBindingObjectSchema>, ctx: z.RefinementCtx): void {
  const adapter = getProviderAdapter(b.provider);
  const issues = adapter.validateBinding(b);
  for (const msg of issues) {
    const lower = msg.toLowerCase();
    const path = lower.includes("baseurl") || lower.includes("endpoint url")
      ? ["baseUrl"]
      : lower.includes("apikeyenv")
        ? ["apiKeyEnv"]
        : lower.includes("headersecrets")
          ? ["headerSecrets"]
          : lower.includes("header")
            ? ["headers"]
            : lower.includes("azuredeployment")
              ? ["azureDeployment"]
              : lower.includes("responsesapi")
                ? ["responsesApi"]
                : lower.includes("awsregion")
                  ? ["awsRegion"]
                  : lower.includes("authmode")
                    ? ["authMode"]
                    : [];
    ctx.addIssue({ code: "custom", path, message: msg });
  }
}

export const baseBindingSchema = rawBindingObjectSchema.superRefine(refineBindingWithAdapter);

export type FallbackBinding = z.infer<typeof baseBindingSchema>;

export const bindingSchema = rawBindingObjectSchema
  .extend({
    fallback: baseBindingSchema.optional(),
  })
  .strict()
  .superRefine(refineBindingWithAdapter);

export const configSchema = z
  .object({
    default: bindingSchema.optional(),
    tiers: z.partialRecord(z.enum(TIER_KEYS), bindingSchema).optional(),
    agents: z.record(z.string(), bindingSchema).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    for (const agentId of Object.keys(cfg.agents ?? {})) {
      if (!AGENT_BY_ID[agentId]) {
        ctx.addIssue({
          code: "custom",
          path: ["agents", agentId],
          message: `unknown office agent "${agentId}"`,
        });
      }
    }
  });

export type Binding = z.infer<typeof bindingSchema>;
export type AgentConfig = z.infer<typeof configSchema>;

export class ConfigError extends Error {}

/** Directory holding seed/import files; tests point DEEPAGENTS_CONFIG_DIR at a temporary folder. */
export function configDir(): string {
  return resolve(/* turbopackIgnore: true */ process.env.DEEPAGENTS_CONFIG_DIR || "config");
}

function issues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

export function parseBinding(value: unknown): Binding {
  const parsed = bindingSchema.safeParse(value);
  if (!parsed.success) throw new ConfigError(`invalid binding — ${issues(parsed.error)}`);
  return parsed.data;
}

export function parseConfig(value: unknown): AgentConfig {
  const parsed = configSchema.safeParse(value ?? {});
  if (!parsed.success) throw new ConfigError(`invalid provider configuration — ${issues(parsed.error)}`);
  return parsed.data;
}

/**
 * Validates that every explicit endpoint URL in a config conforms to the active
 * operator EndpointPolicy (e.g. blocks local/private endpoints unless opted in).
 */
export function enforceConfigEndpointPolicy(
  config: AgentConfig,
  env: Record<string, string | undefined> = process.env,
): void {
  const policy = parseEndpointPolicy(env);
  const checkOne = (scope: string, b: FallbackBinding | Binding | undefined) => {
    if (!b) return;
    const adapter = getProviderAdapter(b.provider);
    const endpoint = adapter.mapEndpoint(b, env);
    if (b.baseUrl && endpoint.effectiveUrl) {
      try {
        validateEndpointUrlStatic(endpoint.effectiveUrl, policy);
      } catch (err) {
        const msg = err instanceof EndpointPolicyError ? err.message : String(err);
        throw new ConfigError(`invalid provider configuration — ${scope}.baseUrl: ${msg}`);
      }
    }
    if ("fallback" in b && b.fallback) {
      checkOne(`${scope}.fallback`, b.fallback);
    }
  };

  checkOne("default", config.default);
  for (const [tier, b] of Object.entries(config.tiers ?? {})) {
    checkOne(`tiers.${tier}`, b);
  }
  for (const [agentId, b] of Object.entries(config.agents ?? {})) {
    checkOne(`agents.${agentId}`, b);
  }
}

/**
 * Sanitizes a config before sending it to any HTTP response or export:
 * scrubs URL user/pass/secret query params and ensures no literal secret headers leak.
 */
export function sanitizeConfigForResponse(
  config: AgentConfig,
  env: Record<string, string | undefined> = process.env,
): AgentConfig {
  const cleanBinding = <T extends FallbackBinding | Binding>(b: T, label: string): T => {
    const migrated = migrateLegacyBindingHeaders(b.headers, b.headerSecrets, label, env);
    const out: Record<string, unknown> = { ...b };
    if (b.baseUrl) out.baseUrl = safeUrl(b.baseUrl);
    if (migrated.headers) out.headers = migrated.headers;
    else delete out.headers;
    if (migrated.headerSecrets) out.headerSecrets = migrated.headerSecrets;
    else delete out.headerSecrets;
    if ("fallback" in b && b.fallback) {
      out.fallback = cleanBinding(b.fallback, `${label}.fallback`);
    }
    return out as T;
  };

  const next: AgentConfig = {};
  if (config.default) next.default = cleanBinding(config.default, "default");
  if (config.tiers && Object.keys(config.tiers).length > 0) {
    next.tiers = {};
    for (const [t, b] of Object.entries(config.tiers)) {
      if (b) next.tiers[t as "0" | "1" | "2"] = cleanBinding(b, `tiers.${t}`);
    }
  }
  if (config.agents && Object.keys(config.agents).length > 0) {
    next.agents = {};
    for (const [id, b] of Object.entries(config.agents)) {
      next.agents[id] = cleanBinding(b, `agents.${id}`);
    }
  }
  return next;
}

export type LoadedConfig = {
  config: AgentConfig;
  source: "file" | "example" | "empty";
  path: string;
  warnings: string[];
};

const seedRuns = new WeakMap<Db, Promise<void>>();

function ensureSeeded(db: Db, dir?: string): Promise<void> {
  let run = seedRuns.get(db);
  if (!run) {
    run = seedIfEmpty(db, { dir }).catch((err) => {
      seedRuns.delete(db);
      throw err;
    });
    seedRuns.set(db, run);
  }
  return run;
}

/** Reads the binding set from SQLite, seeding it on first use. */
export async function loadConfig(dir?: string): Promise<LoadedConfig> {
  const db = await openDb();
  await ensureSeeded(db, dir);
  const [{ config, warnings: readWarnings }, audit] = await Promise.all([
    readBindingsWithWarnings(db),
    latestAudit(db),
  ]);
  const combinedWarnings = [...(audit?.summary.warnings ?? []), ...readWarnings];
  return {
    config: sanitizeConfigForResponse(config),
    source: audit?.summary.source ?? "empty",
    path: audit?.summary.path ?? displayDatabaseUrl(),
    warnings: combinedWarnings,
  };
}

/** Validates and replaces the binding set; enforces outbound URL policy and clears cached models. */
export async function saveConfig(
  value: unknown,
  dir?: string,
  options: { actor?: string; env?: Record<string, string | undefined> } = {},
): Promise<AgentConfig> {
  const config = parseConfig(value);
  enforceConfigEndpointPolicy(config, options.env ?? process.env);
  const db = await openDb();
  await ensureSeeded(db, dir);
  await replaceBindings(db, config, {
    action: "put",
    actor: options.actor ?? "operator",
    summary: { source: "file", path: displayDatabaseUrl() },
  });
  clearModelCache();
  return sanitizeConfigForResponse(config, options.env ?? process.env);
}
