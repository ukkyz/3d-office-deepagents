import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  createDeepAgent,
  FilesystemBackend,
  type CompiledSubAgent,
  type SubAgent,
} from "deepagents";
import { loadConfig, type AgentConfig } from "../config/store";
import { buildModel } from "../llm/factory";
import { resolveBinding, type Env, type ResolvedBinding } from "../llm/registry";
import { AGENT_BY_ID, AGENTS, TIERS, directReports, type OfficeAgent } from "../org";
import { redactSecrets } from "../redact";
import { PhaseOutputSchema } from "./schemas";
import { createRunArtifactTools } from "./tools";

export type ModelResolver = (
  agent: OfficeAgent,
  resolved: ResolvedBinding | null,
  env: Env,
) => Promise<BaseChatModel>;

export type AgentNodeSummary = {
  id: string;
  name: string;
  role: string;
  tier: number;
  boss: string | null;
  directReports: string[];
  binding: {
    provider: string;
    model: string;
    source: string;
    apiKeyEnv: string;
    configured: boolean;
  } | null;
};

export function buildSystemPrompt(agent: OfficeAgent): string {
  const boss = agent.boss ? AGENT_BY_ID[agent.boss] : null;
  const reports = directReports(agent.id);
  return [
    `You are ${agent.name}, ${agent.role} (tier ${agent.tier}: ${TIERS[agent.tier as 0 | 1 | 2]}).`,
    `Duty: ${agent.duty}`,
    boss ? `You report to ${boss.name} (${boss.role}).` : "You are the root orchestrator; you report to no one.",
    reports.length
      ? `Direct reports: ${reports.map((r) => `${r.name} (${r.role}, id: ${r.id})`).join(", ")}.`
      : "You have no direct reports.",
    "Follow the SDLC contract: plan with write_todos, delegate with task, write tests before code, and respect gates.",
    "Write validated structured artifacts using write_run_artifact into the active run workspace.",
  ].join("\n");
}

export async function defaultModelResolver(
  agent: OfficeAgent,
  resolved: ResolvedBinding | null,
  env: Env,
): Promise<BaseChatModel> {
  if (!resolved) {
    throw new Error(`No model binding resolved for agent "${agent.id}" (${agent.name})`);
  }
  const apiKey = env[resolved.apiKeyEnv];
  return buildModel(resolved.binding, { apiKey });
}

export function collectSecrets(config: AgentConfig, env: Env): string[] {
  const secrets = new Set<string>();
  for (const agent of AGENTS) {
    const resolved = resolveBinding(agent, config, env);
    if (resolved) {
      const val = env[resolved.apiKeyEnv];
      if (val) secrets.add(val);
    }
  }
  return [...secrets];
}

export async function inspectAgentGraph(options?: {
  config?: AgentConfig;
  env?: Env;
}): Promise<AgentNodeSummary[]> {
  const env = options?.env ?? process.env;
  const config = options?.config ?? (await loadConfig()).config;

  return AGENTS.map((agent) => {
    const resolved = resolveBinding(agent, config, env);
    return {
      id: agent.id,
      name: agent.name,
      role: agent.role,
      tier: agent.tier,
      boss: agent.boss,
      directReports: directReports(agent.id).map((r) => r.id),
      binding: resolved
        ? {
            provider: resolved.binding.provider,
            model: resolved.binding.model,
            source: resolved.source,
            apiKeyEnv: resolved.apiKeyEnv,
            configured: resolved.configured,
          }
        : null,
    };
  });
}

export async function createOfficeAgentGraph(options: {
  runDir: string;
  config?: AgentConfig;
  env?: Env;
  modelResolver?: ModelResolver;
  onArtifactWritten?: (relPath: string) => void;
}) {
  const env = options.env ?? process.env;
  const config = options.config ?? (await loadConfig()).config;
  const resolveModel = options.modelResolver ?? defaultModelResolver;
  const secrets = collectSecrets(config, env);

  const backend = new FilesystemBackend({
    rootDir: options.runDir,
    virtualMode: true,
  });
  const artifactTools = createRunArtifactTools(options.runDir, options.onArtifactWritten);

  const resolvedModels = new Map<string, BaseChatModel>();
  for (const agent of AGENTS) {
    const binding = resolveBinding(agent, config, env);
    try {
      const model = await resolveModel(agent, binding, env);
      resolvedModels.set(agent.id, model);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(msg, secrets));
    }
  }

  const rootAgent = AGENTS.find((a) => a.tier === 0 && a.boss === null);
  if (!rootAgent) {
    throw new Error("No root orchestrator (tier 0, boss null) found in org.js");
  }

  const buildSpecialistSubAgent = (agent: OfficeAgent): SubAgent => ({
    name: agent.id,
    description: `${agent.name} — ${agent.role}. ${agent.duty}`,
    systemPrompt: buildSystemPrompt(agent),
    model: resolvedModels.get(agent.id)!,
    tools: artifactTools,
  });

  const tier1Leads = directReports(rootAgent.id);
  const tier1SubAgents: CompiledSubAgent[] = tier1Leads.map((lead) => {
    const specialists = directReports(lead.id).map(buildSpecialistSubAgent);
    const leadRunnable = createDeepAgent({
      name: lead.id,
      model: resolvedModels.get(lead.id)!,
      systemPrompt: buildSystemPrompt(lead),
      tools: artifactTools,
      backend,
      subagents: specialists,
    });
    return {
      name: lead.id,
      description: `${lead.name} — ${lead.role}. ${lead.duty}`,
      runnable: leadRunnable,
    };
  });

  const aria = createDeepAgent({
    name: rootAgent.id,
    model: resolvedModels.get(rootAgent.id)!,
    systemPrompt: buildSystemPrompt(rootAgent),
    tools: artifactTools,
    backend,
    subagents: tier1SubAgents,
    responseFormat: PhaseOutputSchema as never,
  });

  return {
    aria,
    rootAgent,
    secrets,
    agentCount: AGENTS.length,
  };
}
