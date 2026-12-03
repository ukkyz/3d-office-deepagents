// Typed view over the browser-side org data. The agent roster lives in
// src/sim/org.js and is never duplicated here.
import { AGENTS as RAW_AGENTS, AGENT_BY_ID as RAW_BY_ID, TIERS } from "../src/sim/org.js";

export type OfficeAgent = {
  id: string;
  name: string;
  role: string;
  tier: number;
  zone: string;
  boss: string | null;
  duty: string;
};

export const AGENTS: OfficeAgent[] = RAW_AGENTS as OfficeAgent[];
export const AGENT_BY_ID = RAW_BY_ID as Record<string, OfficeAgent>;
export { TIERS };

export function directReports(id: string): OfficeAgent[] {
  return AGENTS.filter((a) => a.boss === id);
}

export function agentOrThrow(id: string): OfficeAgent {
  const a = AGENT_BY_ID[id];
  if (!a) throw new Error(`unknown agent "${id}"`);
  return a;
}
