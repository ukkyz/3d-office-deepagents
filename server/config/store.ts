// Provider bindings on disk. config/agents.json is operator state (git-ignored);
// config/agents.example.json is the committed template and the fallback.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { PROVIDER_IDS, PROVIDER_BY_ID, type ProviderId } from "../llm/providers.js";

export const CONFIG_FILE = "agents.json";
export const EXAMPLE_FILE = "agents.example.json";
export const TIER_KEYS = ["0", "1", "2"] as const;

export const bindingSchema = z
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

/** Directory holding the bindings; tests point DEEPAGENTS_CONFIG_DIR at a temporary folder. */
export function configDir(): string {
  return resolve(process.env.DEEPAGENTS_CONFIG_DIR || "config");
}

function issues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

export function parseConfig(value: unknown): AgentConfig {
  const parsed = configSchema.safeParse(value ?? {});
  if (!parsed.success) throw new ConfigError(`invalid provider configuration — ${issues(parsed.error)}`);
  return parsed.data;
}

export type LoadedConfig = { config: AgentConfig; source: "file" | "example" | "empty"; path: string; warnings: string[] };

export function loadConfig(dir = configDir()): LoadedConfig {
  const wanted = join(dir, CONFIG_FILE);
  const example = join(dir, EXAMPLE_FILE);
  if (existsSync(wanted)) {
    try {
      return { config: parseConfig(JSON.parse(readFileSync(wanted, "utf8"))), source: "file", path: wanted, warnings: [] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const fallback = readExample(example);
      return {
        ...fallback,
        warnings: [`${wanted} is unusable (${message}); ${fallback.source === "example" ? "using the example file" : "starting empty"}`],
      };
    }
  }
  return readExample(example);
}

function readExample(example: string): LoadedConfig {
  if (!existsSync(example)) return { config: {}, source: "empty", path: example, warnings: [] };
  try {
    return { config: parseConfig(JSON.parse(readFileSync(example, "utf8"))), source: "example", path: example, warnings: [] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { config: {}, source: "empty", path: example, warnings: [`${example} is unusable (${message}); starting empty`] };
  }
}

/** Validates and writes config/agents.json (creating the directory if needed). */
export function saveConfig(value: unknown, dir = configDir()): AgentConfig {
  const config = parseConfig(value);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CONFIG_FILE), JSON.stringify(config, null, 2) + "\n");
  return config;
}
