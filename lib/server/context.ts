// Builds the request envelope an agent would send to its model. Used by the
// Context page so operators can see exactly which pieces make up the prompt.
import { QA_AGENT_IDS, buildSystemPrompt } from "./agents/graph";
import { loadConfig } from "./config/store";
import { resolveBinding } from "./llm/registry";
import { AGENT_BY_ID, TIERS, directReports } from "./org";
import { providerAuthHeaders, redactHeaders, safeUrl } from "./redact";

const BASE_TOOLS = [
  "write_todos",
  "ls",
  "read_file",
  "write_file",
  "edit_file",
  "delete",
  "glob",
  "grep",
  "write_run_artifact",
  "read_run_artifact",
  "list_run_artifacts",
];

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
    authMode: string;
    apiKeyEnv: string | null;
    credentialSource: string;
    configured: boolean;
    configurationNote: string | null;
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
  const systemPrompt = buildSystemPrompt(agent);

  const tools = [
    ...BASE_TOOLS,
    ...(reports.length > 0 ? ["task"] : []),
    ...(QA_AGENT_IDS.has(agentId) ? ["run_tests"] : []),
  ];

  const authHeaderPreview =
    resolved?.authMode === "none"
      ? {}
      : resolved?.configured
        ? providerAuthHeaders(resolved.binding.provider, true)
        : { authorization: "[missing key]" };

  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    ...authHeaderPreview,
    ...redactHeaders(resolved?.binding.headers ?? {}, resolved?.binding.headerSecrets),
  };

  const body: Record<string, unknown> = {
    model: resolved?.binding.model ?? null,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: "<run request: title + details>" },
    ],
    tools: tools.map((name) => ({ type: "function", function: { name } })),
    temperature: resolved?.binding.temperature ?? 0,
    stream: true,
  };
  if (resolved?.binding.maxTokens) body.max_tokens = resolved.binding.maxTokens;
  if (resolved?.binding.azureDeployment) body.azureDeployment = resolved.binding.azureDeployment;
  if (resolved?.binding.awsRegion) body.awsRegion = resolved.binding.awsRegion;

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
          authMode: resolved.authMode,
          apiKeyEnv: resolved.apiKeyEnv,
          credentialSource: resolved.credentialSource,
          configured: resolved.configured,
          configurationNote: resolved.configurationNote,
          keyHint: resolved.keyHint ?? null,
          source: resolved.source,
        }
      : null,
    systemPrompt,
    tools,
    request: { headers, body },
  };
}
