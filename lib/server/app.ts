// Service composition shared by the route handlers: config view, org tree,
// probe targeting and one-time application of the saved office document.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { loadConfig } from "./config/store";
import { openDb } from "./db/client";
import { readOfficeConfig, readProbes } from "./db/repository";
import type { BindingScope } from "./db/schema";
import { allAgentStatuses, anyConfigured, type AgentStatus } from "./llm/registry";
import { AGENTS, applyOffice } from "./org";
import { mergeOfficeConfig } from "./office/config";

export type TreeNode = {
  id: string;
  name: string;
  role: string;
  tier: number;
  reportsTo: string | null;
  provider: string | null;
  model: string | null;
  label: string;
  configured: boolean;
  source: string | null;
  children: TreeNode[];
};

export function pkgVersion(name: string): string | null {
  try {
    return JSON.parse(readFileSync(resolve(process.cwd(), "node_modules", name, "package.json"), "utf8")).version as string;
  } catch {
    return null;
  }
}

export function tree(statuses: AgentStatus[]): TreeNode | null {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const build = (id: string): TreeNode | null => {
    const s = byId.get(id);
    if (!s) return null;
    return {
      id: s.id,
      name: s.name,
      role: s.role,
      tier: s.tier,
      reportsTo: s.boss,
      provider: s.provider,
      model: s.model,
      label: s.label,
      configured: s.configured,
      source: s.source,
      children: AGENTS.filter((a) => a.boss === id).map((a) => build(a.id)).filter((n): n is TreeNode => n !== null),
    };
  };
  return build("aria");
}

/**
 * Reconciles the shared org module with the saved office document.
 *
 * Next.js may evaluate route modules in separate bundles/processes, so a
 * module-level "already applied" flag is not a reliable source of truth. Every
 * consumer (agents, context, config, probes) calls this before reading the
 * roster; applying an unchanged document is a cheap no-op in org.js.
 */
export async function ensureOffice(): Promise<void> {
  const saved = await readOfficeConfig(await openDb());
  applyOffice(mergeOfficeConfig(saved));
}

export async function configView() {
  await ensureOffice();
  const db = await openDb();
  const loaded = await loadConfig();
  const agents = allAgentStatuses(loaded.config);
  const probes = await readProbes(db);
  return { loaded, agents, configured: anyConfigured(agents), probes };
}

/** Which row a probe belongs to: an agent row, a named scope, or the ad-hoc default. */
export function probeTarget(body: { agentId?: string; scope?: string }, agentId: string | null): { scope: BindingScope; ref: string } {
  if (agentId) return { scope: "agent", ref: agentId };
  if (body.scope === "default") return { scope: "default", ref: "" };
  const match = /^(tier|agent):([A-Za-z0-9_-]+)$/.exec(body.scope ?? "");
  if (match) return { scope: match[1] as BindingScope, ref: match[2] };
  return { scope: "default", ref: "" };
}
