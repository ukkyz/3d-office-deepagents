// Provider bindings live in SQLite. config/agents.json is seed/import material only
// (git-ignored operator state); config/agents.example.json is the committed template.
import { resolve } from "node:path";
import { z } from "zod";
import { displayDatabaseUrl, openDb, type Db } from "../db/client";
import { latestAudit, readBindings, replaceBindings, seedIfEmpty } from "../db/repository";
import { PROVIDER_IDS, PROVIDER_BY_ID, type ProviderId } from "../llm/providers";

export const CONFIG_FILE = "agents.json";
export const EXAMPLE_FILE = "agents.example.json";
export const TIER_KEYS = ["0", "1", "2"] as const;

const baseBindingSchema = z
  .object({
    provider: z.enum(PROVIDER_IDS as [ProviderId, ...ProviderId[]]),
    model: z.string().trim().min(1).max(200),
    baseUrl: z.string().url().optional(),
    apiKeyEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "apiKeyEnv must be an environment variable name")
      .optional(),
    temperature: z.coerce.number().min(0).max(2).optional(),
    maxTokens: z.coerce.number().int().min(1).max(400_000).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    responsesApi: z.boolean().optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    if (PROVIDER_BY_ID[b.provider]?.needsBaseUrl && !b.baseUrl) {
      ctx.addIssue({ code: "custom", path: ["baseUrl"], message: `provider "${b.provider}" needs a baseUrl` });
    }
  });

export type FallbackBinding = z.infer<typeof baseBindingSchema>;

export const bindingSchema = baseBindingSchema
  .extend({
    fallback: baseBindingSchema.optional(),
  })
  .strict();

export const configSchema = z
  .object({
    default: bindingSchema.optional(),
    tiers: z.partialRecord(z.enum(TIER_KEYS), bindingSchema).optional(),
    agents: z.record(z.string(), bindingSchema).optional(),
  })
  .strict();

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

export function parseConfig(value: unknown): AgentConfig {
  const parsed = configSchema.safeParse(value ?? {});
  if (!parsed.success) throw new ConfigError(`invalid provider configuration — ${issues(parsed.error)}`);
  return parsed.data;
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
  const [config, audit] = await Promise.all([readBindings(db), latestAudit(db)]);
  return {
    config,
    source: audit?.summary.source ?? "empty",
    path: audit?.summary.path ?? displayDatabaseUrl(),
    warnings: audit?.summary.warnings ?? [],
  };
}

/** Validates and replaces the binding set; the previous JSON write is now a DB transaction. */
export async function saveConfig(value: unknown, dir?: string): Promise<AgentConfig> {
  const config = parseConfig(value);
  const db = await openDb();
  await ensureSeeded(db, dir);
  await replaceBindings(db, config, {
    action: "put",
    actor: "operator",
    summary: { source: "file", path: displayDatabaseUrl() },
  });
  return config;
}
