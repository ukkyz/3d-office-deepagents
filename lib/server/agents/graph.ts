import path from "node:path";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import {
  createDeepAgent,
  createSubAgentMiddleware,
  FilesystemBackend,
  type CompiledSubAgent,
  type FilesystemPermission,
} from "deepagents";
import { createMiddleware } from "langchain";
import { authSecrets } from "../auth";
import { loadConfig, type AgentConfig } from "../config/store";
import { getProviderAdapter } from "../llm/adapters";
import { buildModel } from "../llm/factory";
import { resolveBinding, type Env, type ResolvedBinding } from "../llm/registry";
import {
  ResilientChatModel,
  type CircuitBreakerRegistry,
  type FallbackSwitchEvent,
  type RunnableTarget,
} from "../llm/resilience";
import { parseEndpointPolicy } from "../llm/url-policy";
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
    authMode: string;
    apiKeyEnv: string | null;
    configured: boolean;
  } | null;
};

/**
 * First-match-wins filesystem permission rules per office role/tier.
 * - Control/log files (/trace.jsonl, /events.jsonl) are denied for both read and write.
 * - /run.json and /artifacts/** deny raw write_file/edit_file/delete so gate state cannot
 *   be forged and SDLC artifacts must pass through the schema-validating write_run_artifact tool.
 * - Write paths are least-privilege allowlisted by zone/tier, followed by write default-deny.
 */
export function permissionsForOfficeAgent(agent: OfficeAgent): FilesystemPermission[] {
  const writeAllowPaths: string[] = (() => {
    if (agent.tier === 0) {
      return ["/notes/**"];
    }
    if (agent.id === "pandu") {
      return ["/playbook/**", "/docs/**", "/notes/**"];
    }
    switch (agent.zone) {
      case "sec":
        return ["/security/**", "/notes/**"];
      case "qa":
        return ["/playbook/**", "/tests/**", "/notes/**"];
      case "arch":
      case "product":
        return ["/docs/**", "/specs/**", "/notes/**"];
      case "eng":
      case "ops":
      default:
        return [
          "/workspace/**",
          "/src/**",
          "/app/**",
          "/lib/**",
          "/config/**",
          "/deploy/**",
          "/docs/**",
          "/notes/**",
        ];
    }
  })();

  return [
    {
      operations: ["read", "write"],
      paths: ["/trace.jsonl", "/events.jsonl"],
      mode: "deny",
    },
    {
      operations: ["write"],
      paths: ["/run.json", "/artifacts", "/artifacts/**"],
      mode: "deny",
    },
    {
      operations: ["write"],
      paths: writeAllowPaths,
      mode: "allow",
    },
    {
      operations: ["write"],
      paths: ["/**"],
      mode: "deny",
    },
    {
      operations: ["read"],
      paths: ["/**"],
      mode: "allow",
    },
  ];
}

export function buildSystemPrompt(agent: OfficeAgent): string {
  const boss = agent.boss ? AGENT_BY_ID[agent.boss] : null;
  const reports = directReports(agent.id);
  return [
    `You are ${agent.name}, ${agent.role} (tier ${agent.tier}: ${TIERS[agent.tier as 0 | 1 | 2]}).`,
    `Duty: ${agent.duty}`,
    boss ? `You report to ${boss.name} (${boss.role}).` : "You are the root orchestrator; you report to no one.",
    reports.length
      ? `Direct reports: ${reports.map((r) => `${r.name} (${r.role}, id: ${r.id})`).join(", ")}. You may ONLY delegate via task to these direct reports.`
      : "You have no direct reports; complete assigned work directly using your tools.",
    "Follow the SDLC contract: plan with write_todos, write tests before code, and respect gates.",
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
  return buildModel(resolved.binding, { env });
}

export function collectSecrets(config: AgentConfig, env: Env): string[] {
  const secrets = new Set<string>([...observabilitySecrets(env), ...authSecrets(env)]);
  const policy = parseEndpointPolicy(env);

  for (const [k, v] of Object.entries(env)) {
    if (v && v.trim().length >= 4 && /(KEY|SECRET|TOKEN|HASH|PASSWORD)/i.test(k)) {
      secrets.add(v.trim());
    }
  }

  for (const agent of AGENTS) {
    const resolved = resolveBinding(agent, config, env);
    if (!resolved) continue;

    const adapter = getProviderAdapter(resolved.binding.provider);
    const creds = adapter.resolveCredentials(
      adapter.applyServerDefaults(resolved.binding),
      env,
      policy,
    );
    for (const s of creds.secretMaterial) secrets.add(s);

    if (resolved.binding.fallback) {
      const fb = resolved.binding.fallback;
      const fbAdapter = getProviderAdapter(fb.provider);
      const fbCreds = fbAdapter.resolveCredentials(
        fbAdapter.applyServerDefaults(fb),
        env,
        policy,
      );
      for (const s of fbCreds.secretMaterial) secrets.add(s);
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
            authMode: resolved.authMode,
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
  const policy = parseEndpointPolicy(env);

  // Non-sandbox FilesystemBackend rooted at runDir with virtualMode: true (no shell execution tool).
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
        const fbAdapter = getProviderAdapter(fb.provider);
        const fbCreds = fbAdapter.resolveCredentials(fbAdapter.applyServerDefaults(fb), env, policy);
        const fbEndpoint = fbAdapter.mapEndpoint(fb, env);
        const fbResolved: ResolvedBinding = {
          agentId: agent.id,
          binding: fb,
          source: binding.source,
          authMode: fbCreds.authMode,
          apiKeyEnv: fbCreds.apiKeyEnv,
          credentialSource: fbCreds.credentialSource,
          configured: fbCreds.configured,
          configurationNote: fbCreds.configurationNote,
          ...(fbCreds.keyHint ? { keyHint: fbCreds.keyHint } : {}),
        };
        fallback = await resolveModel(agent, fbResolved, env);
        fallbackLabel = `${fb.provider}/${fb.model}`;
        fallbackProvider = fb.provider;
        fallbackKey = `${fb.provider}:${fbEndpoint.effectiveUrl ?? "default"}`;
      }

      const primaryProvider = binding?.binding.provider ?? "custom";
      const primaryLabel = binding ? `${binding.binding.provider}/${binding.binding.model}` : `model/${agent.id}`;
      const primaryEndpoint = binding
        ? getProviderAdapter(binding.binding.provider).mapEndpoint(binding.binding, env).effectiveUrl
        : undefined;
      const primaryKey = `${primaryProvider}:${primaryEndpoint ?? "default"}`;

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

  // Leaf agents replace built-in subAgentMiddleware with a no-op so neither `task`
  // nor `general-purpose` exists on agents without direct reports.
  const noSubAgentMiddleware = createMiddleware({ name: "subAgentMiddleware" });

  const agentRunnables = new Map<string, ReturnType<typeof createDeepAgent>>();

  const compileAgentNode = (
    agent: OfficeAgent,
    extra: { responseFormat?: unknown } = {},
  ): ReturnType<typeof createDeepAgent> => {
    const reports = directReports(agent.id);
    const compiledReports: CompiledSubAgent[] = reports.map((child) => ({
      name: child.id,
      description: `${child.name} — ${child.role}. ${child.duty}`,
      runnable: compileAgentNode(child),
    }));

    const agentModel = resolvedModels.get(agent.id)!;
    const agentTools = toolsForOfficeAgent(agent.id, artifactTools, runTestsTool);
    const agentPrompt = buildSystemPrompt(agent);

    const delegationMiddleware =
      compiledReports.length > 0
        ? createSubAgentMiddleware({
            defaultModel: agentModel,
            defaultTools: agentTools,
            subagents: compiledReports,
            generalPurposeAgent: false,
            parentSystemPrompt: agentPrompt,
          })
        : noSubAgentMiddleware;

    const compiled = createDeepAgent({
      name: agent.id,
      model: agentModel,
      systemPrompt: agentPrompt,
      tools: agentTools,
      backend,
      permissions: permissionsForOfficeAgent(agent),
      // Replaces DeepAgents' default subAgentMiddleware by matching name="subAgentMiddleware"
      // without duplicating SummarizationMiddleware or FilesystemMiddleware.
      middleware: [delegationMiddleware],
      ...(extra.responseFormat ? { responseFormat: extra.responseFormat as never } : {}),
    });

    agentRunnables.set(agent.id, compiled);
    return compiled;
  };

  const aria = compileAgentNode(rootAgent, { responseFormat: PhaseOutputSchema });

  return {
    aria,
    agentRunnables,
    rootAgent,
    secrets,
    agentCount: AGENTS.length,
    qaToolAgentIds: [...QA_AGENT_IDS],
  };
}
