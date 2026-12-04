// Builds the request envelope an agent would send to its model. Used by the
// Context page so operators can see exactly which pieces make up the prompt.
import { loadConfig } from "./config/store.js";
import { AGENT_BY_ID, TIERS, directReports } from "./org.js";
import { providerAuthHeaders, safeUrl } from "./redact.js";
import { resolveBinding } from "./llm/registry.js";

const TOOL_NAMES = ["write_todos", "read_file", "write_file", "edit_file", "ls", "glob", "grep", "task"];

export type AgentContext = {
  agent: {
    id: string;
    name: string;
    role: string;
    tier: number;
    tierLabel: string;
    boss: string | null;
    bossName: string | null;
    duty: string;
    reports: { id: string; name: string; role: string }[];
  };
  binding: {
    provider: string;
    model: string;
    baseUrl: string | null;
    apiKeyEnv: string;
    configured: boolean;
    keyHint: string | null;
    source: string;
  } | null;
  systemPrompt: string;
  tools: string[];
  request: {
    headers: Record<string, string>;
    body: Record<string, unknown>;
  };
};

export async function buildAgentContext(agentId: string): Promise<AgentContext | null> {
  const agent = AGENT_BY_ID[agentId];
  if (!agent) return null;
  const { config } = await loadConfig();
  const resolved = resolveBinding(agent, config);
  const reports = directReports(agentId);
  const boss = agent.boss ? AGENT_BY_ID[agent.boss] : null;
  const systemPrompt = [
    `You are ${agent.name}, ${agent.role} (tier ${agent.tier}: ${TIERS[agent.tier as 0 | 1 | 2]}).`,
    `Duty: ${agent.duty}`,
    boss ? `You report to ${boss.name} (${boss.role}).` : "You are the root orchestrator; you report to no one.",
    reports.length
      ? `Direct reports: ${reports.map((r) => `${r.name} (${r.role})`).join(", ")}.`
      : "You have no direct reports.",
    "Follow the SDLC contract: plan with write_todos, delegate with task, write tests before code, and respect gates.",
  ].join("\n");

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    ...(resolved?.configured
      ? providerAuthHeaders(resolved.binding.provider, true)
      : { authorization: "[missing key]" }),
    ...(resolved?.binding.headers
      ? Object.fromEntries(
          Object.entries(resolved.binding.headers).map(([name, value]) => [
            name,
            /^(authorization|proxy-authorization|x-api-key|api-key|cookie)$/i.test(name) ? "[redacted]" : value,
          ]),
        )
      : {}),
  };
  const body: Record<string, unknown> = {
    model: resolved?.binding.model ?? null,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: "<run request: title + details>" },
    ],
    tools: TOOL_NAMES.map((name) => ({ type: "function", function: { name } })),
    temperature: resolved?.binding.temperature ?? 0,
    stream: true,
  };
  if (resolved?.binding.maxTokens) body.max_tokens = resolved.binding.maxTokens;

  return {
    agent: {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      tier: agent.tier,
      tierLabel: TIERS[agent.tier as 0 | 1 | 2],
      boss: agent.boss,
      bossName: boss?.name ?? null,
      duty: agent.duty,
      reports: reports.map((r) => ({ id: r.id, name: r.name, role: r.role })),
    },
    binding: resolved
      ? {
          provider: resolved.binding.provider,
          model: resolved.binding.model,
          baseUrl: safeUrl(resolved.binding.baseUrl) ?? null,
          apiKeyEnv: resolved.apiKeyEnv,
          configured: resolved.configured,
          keyHint: resolved.keyHint ?? null,
          source: resolved.source,
        }
      : null,
    systemPrompt,
    tools: TOOL_NAMES,
    request: { headers, body },
  };
}