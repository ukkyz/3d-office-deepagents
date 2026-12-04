// Editable office layout and roster. The simulation needs the same 20 agent ids and
// nine zones, so the editor changes their attributes rather than adding/removing them.
import { z } from "zod";
import type { OfficeAgentConfig, OfficeConfig, OfficeZone } from "../db/schema";
import { DEFAULT_OFFICE } from "../../office/sim/org.js";

// Snapshot taken before any editor change is applied to the live org module.
const DEFAULTS = DEFAULT_OFFICE as unknown as { zones: Record<string, OfficeZone>; agents: Record<string, OfficeAgentConfig> };

function cloneDefaults(): OfficeConfig {
  return {
    zones: Object.fromEntries(
      Object.values(DEFAULTS.zones).map((zone) => [zone.id, { ...zone, c: [zone.c[0], zone.c[1]] }]),
    ),
    agents: Object.fromEntries(Object.values(DEFAULTS.agents).map((agent) => [agent.id, { ...agent }])),
  };
}

export class OfficeConfigError extends Error {}

const zoneSchema = z
  .object({
    id: z.string(),
    name: z.string().trim().min(1).max(80),
    c: z.tuple([z.number(), z.number()]),
    door: z.enum(["n", "s"]),
    color: z.number().int().min(0).max(0xffffff),
  })
  .strict();

const agentSchema = z
  .object({
    id: z.string(),
    name: z.string().trim().min(1).max(80),
    role: z.string().trim().min(1).max(120),
    tier: z.number().int().min(0).max(2),
    zone: z.string(),
    boss: z.string().nullable(),
    duty: z.string().trim().max(500),
  })
  .strict();

export const officeConfigSchema = z
  .object({
    zones: z.record(z.string(), zoneSchema),
    agents: z.record(z.string(), agentSchema),
  })
  .strict()
  .superRefine((config, ctx) => {
    for (const [key, zone] of Object.entries(config.zones)) {
      if (zone.id !== key) ctx.addIssue({ code: "custom", path: ["zones", key], message: "zone id must match its key" });
    }
    for (const [key, agent] of Object.entries(config.agents)) {
      if (agent.id !== key) ctx.addIssue({ code: "custom", path: ["agents", key], message: "agent id must match its key" });
      if (!config.zones[agent.zone]) {
        ctx.addIssue({ code: "custom", path: ["agents", key, "zone"], message: `unknown zone "${agent.zone}"` });
      }
      if (agent.boss && !config.agents[agent.boss]) {
        ctx.addIssue({ code: "custom", path: ["agents", key, "boss"], message: `unknown boss "${agent.boss}"` });
      }
      if (agent.boss === agent.id) {
        ctx.addIssue({ code: "custom", path: ["agents", key, "boss"], message: "an agent cannot report to itself" });
      }
    }
  });

export function defaultOfficeConfig(): OfficeConfig {
  return cloneDefaults();
}

export function mergeOfficeConfig(saved: OfficeConfig | null): OfficeConfig {
  const base = cloneDefaults();
  if (!saved) return base;
  return {
    zones: { ...base.zones, ...saved.zones },
    agents: { ...base.agents, ...saved.agents },
  };
}

/** Validates an incoming document and keeps the roster/zone ids the engine knows. */
export function parseOfficeConfig(value: unknown): OfficeConfig {
  const parsed = officeConfigSchema.safeParse(value);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "office"}: ${i.message}`).join("; ");
    throw new OfficeConfigError(`invalid office configuration — ${detail}`);
  }
  const defaults = cloneDefaults();
  const missingZones = Object.keys(defaults.zones).filter((id) => !parsed.data.zones[id]);
  const extraZones = Object.keys(parsed.data.zones).filter((id) => !defaults.zones[id]);
  const missingAgents = Object.keys(defaults.agents).filter((id) => !parsed.data.agents[id]);
  const extraAgents = Object.keys(parsed.data.agents).filter((id) => !defaults.agents[id]);
  if (missingZones.length || extraZones.length || missingAgents.length || extraAgents.length) {
    const parts = [
      missingZones.length ? `missing zones: ${missingZones.join(", ")}` : "",
      extraZones.length ? `unknown zones: ${extraZones.join(", ")}` : "",
      missingAgents.length ? `missing agents: ${missingAgents.join(", ")}` : "",
      extraAgents.length ? `unknown agents: ${extraAgents.join(", ")}` : "",
    ].filter(Boolean);
    throw new OfficeConfigError(`invalid office configuration — ${parts.join("; ")}`);
  }
  return parsed.data;
}