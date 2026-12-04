import path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  createDeepAgent,
  FilesystemBackend,
  type CompiledSubAgent,
  type SubAgent,
} from "deepagents";
import { authSecrets } from "../auth";
import { loadConfig, type AgentConfig } from "../config/store";
import { buildModel } from "../llm/factory";
import { defaultKeyEnv, resolveBinding, type Env, type ResolvedBinding } from "../llm/registry";
import {
  ResilientChatModel,
  type CircuitBreakerRegistry,
  type FallbackSwitchEvent,
  type RunnableTarget,
} from "../llm/resilience";
import { observabilitySecrets } from "../observability";
import { AGENT_BY_ID, AGENTS, TIERS, directReports, type OfficeAgent } from "../org";
import { redactSecrets } from "../redact";
import { PhaseOutputSchema } from "./schemas";
import type { TestExecutionResult, TestRunner } from "./test-runner";
import { createRunArtifactTools, createRunTestsTool } from "./tools";

export const QA_AGENT_IDS = new Set(["qori", "tari", "fajar"]);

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
  const secrets = new Set<string>([...observabilitySecrets(env), ...authSecrets(env)]);
  for (const agent of AGENTS) {
    const resolved = resolveBinding(agent, config, env);
    if (resolved) {
      const val = env[resolved.apiKeyEnv];
      if (val) secrets.add(val);
      if (resolved.binding.fallback) {
        const fbEnv = resolved.binding.fallback.apiKeyEnv ?? defaultKeyEnv(resolved.binding.fallback.provider);
        const fbVal = env[fbEnv];
        if (fbVal) secrets.add(fbVal);
      }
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

export function toolsForOfficeAgent(
  agentId: string,
  artifactTools: ReturnType<typeof createRunArtifactTools>,
  runTestsTool: ReturnType<typeof createRunTestsTool> | null,
) {
  if (runTestsTool && QA_AGENT_IDS.has(agentId)) {
    return [...artifactTools, runTestsTool];
  }
  return artifactTools;
}

export async function createOfficeAgentGraph(options: {
  runId?: string;
  runDir: string;
  config?: AgentConfig;
  env?: Env;
  modelResolver?: ModelResolver;
  onArtifactWritten?: (relPath: string) => void;
  testRunner?: TestRunner;
  targetUrl?: string;
  signal?: AbortSignal;
  onTestResult?: (specPath: string, result: TestExecutionResult) => void;
  onFallbackSwitch?: (event: FallbackSwitchEvent) => void;
  circuitBreakers?: CircuitBreakerRegistry;
  maxRetries?: number;
}) {
  const env = options.env ?? process.env;
  const config = options.config ?? (await loadConfig()).config;
  const resolveModel = options.modelResolver ?? defaultModelResolver;
  const secrets = collectSecrets(config, env);
  const runId = options.runId ?? path.basename(path.resolve(options.runDir));

  const backend = new FilesystemBackend({
    rootDir: options.runDir,
    virtualMode: true,
  });
  const artifactTools = createRunArtifactTools(options.runDir, options.onArtifactWritten);
  const runTestsTool = createRunTestsTool({
    runId,
    runDir: options.runDir,
    runner: options.testRunner,
    defaultTargetUrl: options.targetUrl,
    secrets,
    signal: options.signal,
    onTestResult: options.onTestResult,
  });

  const resolvedModels = new Map<string, BaseChatModel>();
  for (const agent of AGENTS) {
    const binding = resolveBinding(agent, config, env);
    try {
      const primary = await resolveModel(agent, binding, env);
      let fallback: BaseChatModel | null = null;
      let fallbackLabel: string | null = null;
      let fallbackProvider: string | null = null;
      let fallbackKey: string | null = null;

      if (binding?.binding.fallback) {
        const fb = binding.binding.fallback;
        const fbEnv = fb.apiKeyEnv ?? defaultKeyEnv(fb.provider);
        const fbResolved: ResolvedBinding = {
          agentId: agent.id,
          binding: fb,
          source: binding.source,
          apiKeyEnv: fbEnv,
          configured: Boolean((env[fbEnv] ?? "").trim()),
        };
        fallback = await resolveModel(agent, fbResolved, env);
        fallbackLabel = `${fb.provider}/${fb.model}`;
        fallbackProvider = fb.provider;
        fallbackKey = `${fb.provider}:${fb.baseUrl ?? "default"}`;
      }

      const primaryProvider = binding?.binding.provider ?? "custom";
      const primaryLabel = binding ? `${binding.binding.provider}/${binding.binding.model}` : `model/${agent.id}`;
      const primaryKey = `${primaryProvider}:${binding?.binding.baseUrl ?? "default"}`;

      resolvedModels.set(
        agent.id,
        new ResilientChatModel({
          agentId: agent.id,
          primaryLabel,
          primaryProvider,
          primaryKey,
          primary: primary as unknown as RunnableTarget,
          fallbackLabel,
          fallbackProvider,
          fallbackKey,
          fallback: fallback as unknown as RunnableTarget | null,
          maxRetries: options.maxRetries ?? 1,
          secrets,
          circuitBreakers: options.circuitBreakers,
          onFallbackSwitch: options.onFallbackSwitch,
        }) as unknown as BaseChatModel,
      );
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
    tools: toolsForOfficeAgent(agent.id, artifactTools, runTestsTool),
  });

  const tier1Leads = directReports(rootAgent.id);
  const tier1SubAgents: CompiledSubAgent[] = tier1Leads.map((lead) => {
    const specialists = directReports(lead.id).map(buildSpecialistSubAgent);
    const leadRunnable = createDeepAgent({
      name: lead.id,
      model: resolvedModels.get(lead.id)!,
      systemPrompt: buildSystemPrompt(lead),
      tools: toolsForOfficeAgent(lead.id, artifactTools, runTestsTool),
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
    tools: toolsForOfficeAgent(rootAgent.id, artifactTools, runTestsTool),
    backend,
    subagents: tier1SubAgents,
    responseFormat: PhaseOutputSchema as never,
  });

  return {
    aria,
    rootAgent,
    secrets,
    agentCount: AGENTS.length,
    qaToolAgentIds: [...QA_AGENT_IDS],
  };
}
