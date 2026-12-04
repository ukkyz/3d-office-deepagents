// Run controller for real (non-scripted) delivery runs.
//
// Responsibilities:
//   - create the run directory and the gate/phase plan;
//   - compile the gated LangGraph (run-graph.ts) whose phase nodes invoke the
//     DeepAgents hierarchy (phases.ts → graph.ts);
//   - persist every transition (phases, gates, checkpoints) to run.json and
//     trace.jsonl, redacting key material;
//   - pause at gates and resume on operator decisions, including from a fresh
//     process that holds no in-memory checkpoint;
//   - finish by validating artifacts and by rendering the playbook/bundle.
import type { BaseCheckpointSaver } from "@langchain/langgraph";
import { authSecrets } from "../auth";
import { redactSecrets } from "../redact";
import type { AgentConfig } from "../config/store";
import type { Env } from "../llm/registry";
import type { CircuitBreakerRegistry } from "../llm/resilience";
import {
  createLangSmithCallbacks,
  observabilitySecrets,
  structuredLog,
} from "../observability";
import { collectArtifacts, describeManifest } from "./artifacts";
import {
  BudgetExhaustedError,
  RunBudgetAccountant,
  RunCancelledError,
  defaultRunBudget,
} from "./budget";
import { getRetainedRunEvents, publishRunEvent } from "./event-store";
import { createOfficeAgentGraph, inspectAgentGraph, type ModelResolver } from "./graph";
import { buildGatePlan, gateSummary } from "./gates";
import { executePhase, type PhaseGraph } from "./phases";
import {
  createGatedRunGraph,
  extractInterrupt,
  isFailed,
  normalizeDecision,
  resumeCommand,
  threadConfig,
  type GateInterruptPayload,
  type GraphEntry,
} from "./run-graph";
import { RunManager, applyGateDecision, gateAwaiting, runsRoot } from "./runs";
import type {
  GateDecision,
  GateState,
  PhaseState,
  RunBudget,
  RunMetadata,
} from "./schemas";
import { securityGateBlockers, testEvidenceWarnings } from "./security";
import { cancelActiveTestRun, type TestRunner } from "./test-runner";

export type RunRequest = {
  title: string;
  requestType?: "new-app" | "enhancement" | "bugfix";
  iterations?: number;
  runId?: string;
  dryRun?: boolean;
  runsRoot?: string;
  config?: AgentConfig;
  env?: Env;
  modelResolver?: ModelResolver;
  /** Approve every gate automatically (headless/demo). */
  autoApprove?: boolean;
  /** Maximum reviews per gate before the run fails. */
  maxGateAttempts?: number;
  /** Injected checkpointer (tests); one in-memory saver per run otherwise. */
  checkpointer?: BaseCheckpointSaver;
  /** Phase 6: optional test runner & target URL. */
  testRunner?: TestRunner;
  targetUrl?: string;
  /** Phase 7: budgets, timeouts, recursion & resilience overrides. */
  budget?: Partial<RunBudget>;
  phaseTimeoutMs?: number;
  recursionLimit?: number;
  circuitBreakers?: CircuitBreakerRegistry;
  maxRetries?: number;
};

export type RunResult = {
  run: RunMetadata;
  dir: string;
  structuredResponse?: unknown;
  awaitingGate?: GateInterruptPayload | null;
  artifacts?: string[];
};

export type ResumeResult = RunResult;

type LiveSession = {
  graph: ReturnType<typeof createGatedRunGraph>;
  manager: RunManager;
  request: RunRequest;
};

/**
 * In-process sessions keyed by runId. A gate decision reuses the live graph so
 * LangGraph resumes from its own checkpoint; a process restart rebuilds the
 * graph from the persisted phase index instead (see `resumeWithoutSession`).
 */
const sessions = new Map<string, LiveSession>();
const activeControllers = new Map<string, AbortController>();

export function hasLiveSession(runId: string): boolean {
  return sessions.has(runId);
}

/** Clear every in-memory session — used by tests and by the CLI after a run. */
export function resetRunSessions(): void {
  for (const controller of activeControllers.values()) {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  }
  activeControllers.clear();
  sessions.clear();
}

function initialSecrets(env: Env = process.env): string[] {
  const out = new Set<string>([...observabilitySecrets(env), ...authSecrets(env)]);
  for (const [k, v] of Object.entries(env)) {
    if (v && v.length >= 4 && /(KEY|SECRET|TOKEN|HASH)/i.test(k)) out.add(v);
  }
  return [...out];
}

function managerFor(req: RunRequest, secrets: string[] = []): RunManager {
  const merged = [...new Set([...initialSecrets(req.env ?? process.env), ...secrets])];
  return new RunManager(req.runsRoot ?? runsRoot(), merged);
}

function markPhase(run: RunMetadata, step: number, patch: Partial<PhaseState>): RunMetadata {
  const phases = run.phases.map((phase, index) => (index === step ? { ...phase, ...patch } : phase));
  return { ...run, phases, stepIndex: step };
}

function openGate(run: RunMetadata, gateId: string, summary: string, artifacts: string[], attempt: number): RunMetadata | null {
  const now = new Date().toISOString();
  const target = run.gates.find((g) => g.id === gateId);
  // LangGraph replays the gate node on resume; a reviewed attempt must not be
  // re-opened by that replay (status approved/rejected or an explicit review).
  if (target && (target.status === "approved" || target.status === "rejected")) return null;
  if (target && target.reviewedAttempt !== null && target.reviewedAttempt >= attempt) return null;
  const gates = run.gates.map((gate) =>
    gate.id === gateId ? { ...gate, status: "awaiting_approval" as const, openedAt: now } : gate,
  );
  const phases = run.phases.map((phase) =>
    phase.id === target?.phaseId
      ? { ...phase, status: "awaiting_approval" as const, summary, artifacts, finishedAt: now }
      : phase,
  );
  return { ...run, gates, phases, status: "awaiting_approval", currentGateId: gateId };
}

function checkpoint(run: RunMetadata, phaseId: string, status: string, gateId: string | null = null): RunMetadata {
  return {
    ...run,
    checkpoints: [
      ...run.checkpoints,
      { at: new Date().toISOString(), step: run.stepIndex, phaseId, status, gateId },
    ].slice(-120),
  };
}

/** Agent graph factory for one run: models resolve once, artifacts are traced. */
function graphFactory(args: {
  req: RunRequest;
  runId: string;
  runDir: string;
  manager: RunManager;
  secretsRef: { value: string[] };
  signal?: AbortSignal;
  onArtifact?: (relPath: string) => void;
}) {
  const { req, runId, runDir, manager, secretsRef } = args;
  let cached: Promise<PhaseGraph> | null = null;
  return async (): Promise<PhaseGraph> => {
    if (!cached) {
      cached = (async () => {
        const graph = await createOfficeAgentGraph({
          runId,
          runDir,
          config: req.config,
          env: req.env,
          modelResolver: req.modelResolver,
          testRunner: req.testRunner,
          targetUrl: req.targetUrl,
          signal: args.signal,
          circuitBreakers: req.circuitBreakers,
          maxRetries: req.maxRetries,
          onArtifactWritten: (relPath) => {
            args.onArtifact?.(relPath);
            manager.appendTrace(runId, { event: "artifact_written", path: relPath }, secretsRef.value);
            publishRunEvent(
              runId,
              {
                type: "artifact.written",
                phaseId: null,
                agentId: null,
                parentAgentId: null,
                namespace: [],
                payload: { path: relPath },
              },
              { runDir, secrets: secretsRef.value },
            );
          },
          onFallbackSwitch: (event) => {
            manager.appendTrace(
              runId,
              {
                event: "model_fallback_switch",
                agentId: event.agentId,
                from: event.from,
                to: event.to,
                reason: event.reason,
              },
              secretsRef.value,
            );
            publishRunEvent(
              runId,
              {
                type: "model.fallback",
                phaseId: null,
                agentId: event.agentId,
                parentAgentId: null,
                namespace: [],
                payload: {
                  from: event.from,
                  to: event.to,
                  reason: event.reason,
                },
              },
              { runDir, secrets: secretsRef.value },
            );
            structuredLog(
              "warn",
              "model_fallback_switch",
              { runId, agentId: event.agentId, from: event.from, to: event.to },
              secretsRef.value,
            );
          },
        });
        secretsRef.value = [...new Set([...secretsRef.value, ...graph.secrets])];
        manager.withSecrets(secretsRef.value);
        return {
          invoke: async (input, config) => {
            const aria = graph.aria as unknown as {
              invoke: (input: unknown, config?: unknown) => Promise<Record<string, unknown>>;
            };
            const result = await aria.invoke(input, config);
            return result as { structuredResponse?: never } & Record<string, unknown>;
          },
          stream: async (input, config) => {
            const aria = graph.aria as unknown as {
              stream: (input: unknown, config?: unknown) => Promise<AsyncIterable<unknown>>;
            };
            return aria.stream(input, config);
          },
          agentCount: graph.agentCount,
          secrets: graph.secrets,
          rootAgentId: graph.rootAgent.id,
        };
      })();
    }
    return cached;
  };
}

/**
 * Builds the phase callback shared by the initial drive and the rebuild path.
 * Progress is mirrored into run.json after every phase, so a crash never loses
 * more than one phase of work.
 */
function makePhaseRunner(args: {
  runId: string;
  dir: string;
  manager: RunManager;
  secretsRef: { value: string[] };
  createGraph: () => Promise<PhaseGraph>;
  summaries: Map<string, string>;
  req: RunRequest;
  accountant: RunBudgetAccountant;
  callbacks: unknown[];
  signal: AbortSignal;
}) {
  const { runId: id, dir, manager, secretsRef, createGraph, summaries, req, accountant, callbacks, signal } = args;
  return async (step: number, phase: PhaseState) => {
    accountant.assertWithinBudget();
    const current = manager.loadRun(id);
    const plan = buildGatePlan(current.iterations).phases[step];
    if (!plan) throw new Error(`No phase plan for step ${step} in run ${id}`);

    const execution = await executePhase({
      run: current,
      phase: plan,
      runDir: dir,
      deps: {
        createGraph,
        run: () => manager.loadRun(id),
        testRunner: req.testRunner,
        targetUrl: req.targetUrl,
        callbacks,
        recursionLimit: req.recursionLimit,
        signal,
        phaseTimeoutMs: req.phaseTimeoutMs,
        onPhaseStart: () => {
          manager.mutateRun(id, (r) =>
            checkpoint(
              markPhase(r, step, { status: "running", startedAt: new Date().toISOString() }),
              phase.id,
              "phase_started",
            ),
          );
          manager.appendTrace(id, { event: "phase_started", phaseId: phase.id, step }, secretsRef.value);
          publishRunEvent(
            id,
            {
              type: "phase.started",
              phaseId: phase.id,
              agentId: plan.owner,
              parentAgentId: plan.owner === "aria" ? null : "aria",
              namespace: [],
              payload: {
                step,
                label: plan.label,
                owner: plan.owner,
                gateId: plan.gateId ?? null,
              },
            },
            { runDir: dir, secrets: secretsRef.value },
          );
          structuredLog("info", "phase_started", { runId: id, phaseId: phase.id, step }, secretsRef.value);
        },
        onArtifact: (relPath) => {
          manager.mutateRun(id, (r) => ({
            ...r,
            artifacts: [...new Set([...r.artifacts, relPath])].sort(),
            phases: r.phases.map((p, index) =>
              index === step && !p.artifacts.includes(relPath) ? { ...p, artifacts: [...p.artifacts, relPath] } : p,
            ),
          }));
        },
        onSynthesis: (relPath, kind) => {
          manager.appendTrace(id, { event: "artifact_synthesized", path: relPath, kind }, secretsRef.value);
          manager.mutateRun(id, (r) => ({ ...r, artifacts: [...new Set([...r.artifacts, relPath])].sort() }));
          publishRunEvent(
            id,
            {
              type: "artifact.synthesized",
              phaseId: phase.id,
              agentId: plan.owner,
              parentAgentId: null,
              namespace: [],
              payload: { path: relPath, kind },
            },
            { runDir: dir, secrets: secretsRef.value },
          );
        },
        onTddCheck: (info) => {
          manager.appendTrace(
            id,
            {
              event: "tdd_check",
              iteration: info.iteration,
              tddVerified: info.tddVerified,
              ...(info.reason ? { reason: info.reason } : {}),
            },
            secretsRef.value,
          );
          publishRunEvent(
            id,
            {
              type: "tdd.checked",
              phaseId: phase.id,
              agentId: "qori",
              parentAgentId: "aria",
              namespace: [],
              payload: {
                iteration: info.iteration,
                tddVerified: info.tddVerified,
                ...(info.reason ? { reason: info.reason } : {}),
              },
            },
            { runDir: dir, secrets: secretsRef.value },
          );
        },
        onStreamEvent: (streamEv) => {
          publishRunEvent(id, streamEv, { runDir: dir, secrets: secretsRef.value });
        },
        onTestUnavailable: (info) => {
          manager.appendTrace(
            id,
            {
              event: "test_execution_unavailable",
              iteration: info.iteration,
              status: info.status,
              reason: info.reason,
            },
            secretsRef.value,
          );
        },
      },
    });

    accountant.assertWithinBudget();

    const usageSnapshot = accountant.snapshot();
    manager.mutateRun(id, (r) => {
      const manifest = collectArtifacts(dir, id);
      const written = manifest.files.map((f) => f.path);
      const phases = r.phases.map((p, index) =>
        index === step ? { ...p, summary: execution.summary, artifacts: written } : p,
      );
      return checkpoint(
        { ...r, phases, artifacts: written, stepIndex: step, usage: usageSnapshot },
        phase.id,
        "phase_completed",
      );
    });
    manager.appendTrace(
      id,
      {
        event: "phase_completed",
        phaseId: phase.id,
        summary: execution.summary,
        missing: execution.missingAfter,
        degraded: execution.degraded ?? null,
        usage: usageSnapshot,
      },
      secretsRef.value,
    );
    publishRunEvent(
      id,
      {
        type: "phase.completed",
        phaseId: phase.id,
        agentId: plan.owner,
        parentAgentId: plan.owner === "aria" ? null : "aria",
        namespace: [],
        payload: {
          summary: execution.summary,
          missing: execution.missingAfter,
          degraded: execution.degraded ?? null,
        },
      },
      { runDir: dir, secrets: secretsRef.value },
    );
    structuredLog(
      "info",
      "phase_completed",
      { runId: id, phaseId: phase.id, budget: usageSnapshot },
      secretsRef.value,
    );
    summaries.set(phase.id, execution.summary);
    return { summary: execution.summary };
  };
}

/** Event hooks shared by both graph-driving paths. */
function gateHooks(runId: string, dir: string, manager: RunManager, secretsRef: { value: string[] }) {
  return {
    onGateOpened: (payload: GateInterruptPayload) => {
      const id = runId;
      const opened = manager.mutateRun(id, (current) => {
        const next = openGate(current, payload.gateId, payload.summary, payload.artifacts, payload.attempt);
        return next ? checkpoint(next, payload.phaseId, "gate_opened", payload.gateId) : current;
      });
      if (opened.gates.find((g) => g.id === payload.gateId)?.reviewedAttempt === payload.attempt) return;
      manager.appendTrace(
        id,
        {
          event: "gate_opened",
          gateId: payload.gateId,
          gateName: payload.gateName,
          phaseId: payload.phaseId,
          attempt: payload.attempt,
          criteria: payload.criteria,
          requires: payload.requires,
          summary: payload.summary,
        },
        secretsRef.value,
      );
      publishRunEvent(
        id,
        {
          type: "gate.opened",
          phaseId: payload.phaseId,
          agentId: "aria",
          parentAgentId: null,
          namespace: [],
          payload: {
            gateId: payload.gateId,
            gateName: payload.gateName,
            phaseId: payload.phaseId,
            attempt: payload.attempt,
            criteria: payload.criteria,
            requires: payload.requires,
            summary: payload.summary,
            blockers: payload.blockers ?? [],
            warnings: payload.warnings ?? [],
          },
        },
        { runDir: dir, secrets: secretsRef.value },
      );
      // LangGraph has not returned yet; flush the pause line now so a reader of
      // trace.jsonl sees gate_opened followed by run_paused, in that order.
      manager.appendTrace(id, { event: "run_paused", gateId: payload.gateId, attempt: payload.attempt }, secretsRef.value);
      publishRunEvent(
        id,
        {
          type: "run.paused",
          phaseId: payload.phaseId,
          agentId: "aria",
          parentAgentId: null,
          namespace: [],
          payload: { gateId: payload.gateId, attempt: payload.attempt },
        },
        { runDir: dir, secrets: secretsRef.value },
      );
    },
    onGateDecided: (gateId: string, decided: GateDecision) => {
      const id = runId;
      const outcome = manager.mutateRun(id, (current) => {
        const gate = current.gates.find((g) => g.id === gateId);
        const recorded = gate?.history.some((h) => h.at === decided.at && h.reviewer === decided.reviewer && h.decision === decided.decision);
        // resumeRun() already traced + checkpointed this decision before resume.
        if (recorded) return current;
        // A gate that is already awaiting the next review (the API resumed a
        // rejection) must not be closed again by the replay of that decision.
        if (gate?.status === "awaiting_approval" && decided.decision === "reject") return current;
        const rework = decided.decision === "reject" && (gate?.attempt ?? 1) < current.maxGateAttempts;
        const verb = decided.decision === "approve" ? "approved" : "rejected";
        const applied = applyGateDecision(current, gateId, { ...decided }, { rework });
        // A phase is not "awaiting_approval" once its gate has been signed.
        const phases = applied.phases.map((phase) =>
          phase.id === gate?.phaseId && phase.status === "awaiting_approval"
            ? { ...phase, status: decided.decision === "approve" ? ("completed" as const) : ("rejected" as const) }
            : phase,
        );
        return checkpoint({ ...applied, phases }, gate?.phaseId ?? "unknown", `gate_${verb}`, gateId);
      });
      const alreadyRecorded = outcome.gates.find((g) => g.id === gateId)?.history.some((h) => h.at === decided.at);
      if (!alreadyRecorded) return;
      manager.appendTrace(
        id,
        {
          event: decided.decision === "approve" ? "gate_approved" : "gate_rejected",
          gateId,
          reviewer: decided.reviewer,
          note: decided.note,
          at: decided.at,
        },
        secretsRef.value,
      );
      publishRunEvent(
        id,
        {
          type: "gate.decided",
          phaseId: outcome.gates.find((g) => g.id === gateId)?.phaseId ?? null,
          agentId: "aria",
          parentAgentId: null,
          namespace: [],
          payload: {
            gateId,
            decision: decided.decision,
            reviewer: decided.reviewer,
            note: decided.note,
          },
        },
        { runDir: dir, secrets: secretsRef.value },
      );
    },
    onPhase: (step: number, phase: PhaseState, status: "running" | "completed") => {
      if (status !== "completed") return;
      const id = runId;
      manager.mutateRun(id, (r) => markPhase(r, step, { status: "completed", finishedAt: new Date().toISOString() }));
    },
  };
}

function hydrateManager(manager: RunManager, id: string): RunManager {
  return manager.bind(id);
}

/* ------------------------------------------------------------------ */
/* Entry point: start (or continue) a run                              */
/* ------------------------------------------------------------------ */

export async function executeAgentRun(req: RunRequest): Promise<RunResult> {
  const title = req.title?.trim();
  if (!title) throw new Error("Request title must not be empty");

  const budget = defaultRunBudget(req.budget, req.env ?? process.env);
  const manager = managerFor(req);
  const { run: created, dir } = manager.createRun({
    runId: req.runId,
    title,
    requestType: req.requestType ?? "new-app",
    iterations: req.iterations ?? 1,
    status: req.dryRun ? "dry-run" : "running",
    autoApprove: req.autoApprove ?? false,
    maxGateAttempts: req.maxGateAttempts ?? 3,
    budget,
  });
  hydrateManager(manager, created.runId);

  if (req.dryRun) {
    const nodes = await inspectAgentGraph({ config: req.config, env: req.env });
    manager.appendTrace(created.runId, {
      event: "dry_run",
      agentCount: nodes.length,
      configuredCount: nodes.filter((n) => n.binding?.configured).length,
    });
    const updated = manager.updateRun(created.runId, {
      status: "dry-run",
      agentsInvolved: nodes.map((n) => n.id),
      summary: `Dry run inspected ${nodes.length} agents.`,
    });
    return { run: updated, dir, artifacts: [], awaitingGate: null };
  }

  manager.appendTrace(created.runId, {
    event: "run_started",
    title: created.title,
    requestType: created.requestType,
    iterations: created.iterations,
    autoApprove: created.autoApprove,
    budget,
  });
  publishRunEvent(
    created.runId,
    {
      type: "run.started",
      phaseId: null,
      agentId: "aria",
      parentAgentId: null,
      namespace: [],
      payload: {
        title: created.title,
        requestType: created.requestType,
        iterations: created.iterations,
        autoApprove: created.autoApprove,
      },
    },
    { runDir: dir, secrets: manager.secrets },
  );
  structuredLog(
    "info",
    "run_started",
    { runId: created.runId, title: created.title, requestType: created.requestType, iterations: created.iterations },
    manager.secrets,
  );

  return runFrom({ req, manager, run: created, dir, entry: { type: "start" }, predecided: {} });
}

/**
 * Starts a run asynchronously on the server: creates `run.json` + initial `run.started`
 * event synchronously so callers can subscribe to `/api/runs/:id/events` immediately.
 */
export async function startAgentRunBackground(
  req: RunRequest,
): Promise<{ run: RunMetadata; dir: string }> {
  const title = req.title?.trim();
  if (!title) throw new Error("Request title must not be empty");

  if (req.dryRun) {
    const res = await executeAgentRun(req);
    return { run: res.run, dir: res.dir };
  }

  const budget = defaultRunBudget(req.budget, req.env ?? process.env);
  const manager = managerFor(req);
  const { run: created, dir } = manager.createRun({
    runId: req.runId,
    title,
    requestType: req.requestType ?? "new-app",
    iterations: req.iterations ?? 1,
    status: "running",
    autoApprove: req.autoApprove ?? false,
    maxGateAttempts: req.maxGateAttempts ?? 3,
    budget,
  });
  hydrateManager(manager, created.runId);

  manager.appendTrace(created.runId, {
    event: "run_started",
    title: created.title,
    requestType: created.requestType,
    iterations: created.iterations,
    autoApprove: created.autoApprove,
    budget,
  });
  publishRunEvent(
    created.runId,
    {
      type: "run.started",
      phaseId: null,
      agentId: "aria",
      parentAgentId: null,
      namespace: [],
      payload: {
        title: created.title,
        requestType: created.requestType,
        iterations: created.iterations,
        autoApprove: created.autoApprove,
      },
    },
    { runDir: dir, secrets: manager.secrets },
  );
  structuredLog(
    "info",
    "run_started",
    { runId: created.runId, title: created.title, requestType: created.requestType, iterations: created.iterations },
    manager.secrets,
  );

  void runFrom({
    req,
    manager,
    run: created,
    dir,
    entry: { type: "start" },
    predecided: {},
  }).catch(() => {
    // failRun() already persists status="failed" and publishes run.failed.
  });

  return { run: created, dir };
}

/** Compiles the gated graph for `run` and drives it from `entry`. */
async function runFrom(args: {
  req: RunRequest;
  manager: RunManager;
  run: RunMetadata;
  dir: string;
  entry: GraphEntry;
  predecided: Record<string, GateDecision>;
  /** Existing session graph to reuse (live resume). */
  existingGraph?: ReturnType<typeof createGatedRunGraph>;
  resume?: ReturnType<typeof resumeCommand>;
}): Promise<RunResult> {
  const { req, manager, dir, entry } = args;
  const run = args.run;
  const runId = run.runId;
  hydrateManager(manager, runId);
  const secretsRef = { value: [...manager.secrets] };
  const summaries = new Map<string, string>();
  // Rebuilt graphs start from the summaries persisted by earlier phases.
  for (const phase of run.phases) if (phase.summary) summaries.set(phase.id, phase.summary);

  const controller = new AbortController();
  activeControllers.set(runId, controller);

  const accountant = new RunBudgetAccountant({
    budget: req.budget ?? run.budget,
    initialUsage: run.usage,
    startedAtMs: Date.now() - (run.usage?.elapsedMs ?? 0),
    signal: controller.signal,
    onExhausted: (err, usage) => {
      manager.appendTrace(
        runId,
        { event: "budget_exhausted", metric: err.metric, message: err.message, usage },
        secretsRef.value,
      );
      structuredLog("warn", "budget_exhausted", { runId, metric: err.metric, usage }, secretsRef.value);
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
    },
  });

  const callbacks: unknown[] = [
    accountant.callbackHandler(),
    ...createLangSmithCallbacks(req.env ?? process.env, {
      runId,
      runName: run.title,
    }),
  ];

  const createGraph = graphFactory({
    req,
    runId,
    runDir: dir,
    manager,
    secretsRef,
    signal: controller.signal,
  });
  const hooks = gateHooks(runId, dir, manager, secretsRef);

  const graph =
    args.existingGraph ??
    createGatedRunGraph({
      run,
      entry,
      predecided: Object.fromEntries(Object.entries(args.predecided).map(([id, d]) => [id, normalizeDecision(d)])),
      autoApprove: req.autoApprove ?? run.autoApprove,
      maxGateAttempts: run.maxGateAttempts,
      checkpointer: req.checkpointer,
      runPhase: makePhaseRunner({
        runId,
        dir,
        manager,
        secretsRef,
        createGraph,
        summaries,
        req,
        accountant,
        callbacks,
        signal: controller.signal,
      }),
      gateSummary: (phaseId: string) => summaries.get(phaseId),
      gateDiagnostics: (gateId: string) => {
        if (!gateId.startsWith("G3.") && gateId !== "G4") return { blockers: [], warnings: [] };
        const manifest = collectArtifacts(dir, runId);
        return {
          blockers: securityGateBlockers(manifest),
          warnings: testEvidenceWarnings(manifest),
        };
      },
      ...hooks,
    });

  sessions.set(runId, { graph, manager, request: req });

  const invoke = graph.invoke.bind(graph) as (input: unknown, config: unknown) => Promise<Record<string, unknown>>;
  const recursionLimit = req.recursionLimit ?? 80;
  try {
    const result = args.resume
      ? await invoke(args.resume, threadConfig(runId, { recursionLimit }))
      : await invoke({}, threadConfig(runId, { recursionLimit }));
    accountant.assertWithinBudget();
    const interrupt = extractInterrupt(result);
    if (interrupt) {
      const usage = accountant.snapshot();
      const current = manager.mutateRun(runId, (r) => ({ ...r, usage }));
      return { run: current, dir, awaitingGate: interrupt, artifacts: current.artifacts };
    }
    const failed = isFailed(result);
    if (failed) return failRun({ manager, dir, runId, message: failed, gateFailure: true, usage: accountant.snapshot() });
    return completeRun({ manager, dir, runId, result, usage: accountant.snapshot() });
  } catch (err) {
    const usage = accountant.snapshot();
    const budgetErr = err instanceof BudgetExhaustedError ? err : accountant.exhausted();
    if (budgetErr) {
      return failRun({ manager, dir, runId, message: budgetErr.message, budgetExhausted: true, usage });
    }
    if (err instanceof RunCancelledError || controller.signal.aborted) {
      const message = err instanceof Error ? err.message : "Run cancelled";
      return failRun({ manager, dir, runId, message, cancelled: true, usage });
    }
    const message = err instanceof Error ? err.message : String(err);
    return failRun({ manager, dir, runId, message, usage });
  } finally {
    if (activeControllers.get(runId) === controller) {
      activeControllers.delete(runId);
    }
  }
}

function applyRejectedPending(run: RunMetadata): RunMetadata {
  return {
    ...run,
    gates: run.gates.map((gate) =>
      gate.status === "awaiting_approval" ? { ...gate, status: "rejected" as const } : gate,
    ),
  };
}

function failRun(args: {
  manager: RunManager;
  dir: string;
  runId: string;
  message: string;
  gateFailure?: boolean;
  cancelled?: boolean;
  budgetExhausted?: boolean;
  usage?: RunMetadata["usage"];
}): RunResult {
  const { manager, dir, runId, message } = args;
  const safeMsg = redactSecrets(message, manager.secrets);
  manager.appendTrace(runId, {
    event: args.cancelled ? "run_cancelled" : "run_failed",
    error: safeMsg,
    gateFailure: args.gateFailure ?? false,
    budgetExhausted: args.budgetExhausted ?? false,
  });
  if (!getRetainedRunEvents(runId, { runDir: dir }).terminal) {
    publishRunEvent(
      runId,
      {
        type: args.cancelled ? "run.cancelled" : "run.failed",
        phaseId: null,
        agentId: null,
        parentAgentId: null,
        namespace: [],
        payload: {
          error: safeMsg,
          reason: safeMsg,
          gateFailure: args.gateFailure ?? false,
          budgetExhausted: args.budgetExhausted ?? false,
        },
      },
      { runDir: dir, secrets: manager.secrets },
    );
  }
  structuredLog(
    args.cancelled ? "warn" : "error",
    args.cancelled ? "run_cancelled" : "run_failed",
    { runId, error: safeMsg },
    manager.secrets,
  );
  const run = manager.mutateRun(runId, (r) => {
    const current = r.status === "awaiting_approval" || r.currentGateId ? applyRejectedPending(r) : r;
    return {
      ...current,
      status: "failed" as const,
      error: safeMsg,
      currentGateId: null,
      ...(args.usage ? { usage: args.usage } : {}),
    };
  });
  sessions.delete(runId);
  throw Object.assign(new Error(safeMsg), { run, dir });
}

function completeRun(args: {
  manager: RunManager;
  dir: string;
  runId: string;
  result: Record<string, unknown>;
  usage?: RunMetadata["usage"];
}): RunResult {
  const { manager, dir, runId, result } = args;
  const manifest = collectArtifacts(dir, runId);
  const structured = (result as { structuredResponse?: unknown }).structuredResponse;
  manager.appendTrace(runId, {
    event: "run_completed",
    artifactCount: manifest.files.length,
    complete: manifest.complete,
    artifacts: describeManifest(manifest),
    ...(args.usage ? { usage: args.usage } : {}),
  });
  structuredLog(
    "info",
    "run_completed",
    { runId, artifactCount: manifest.files.length, usage: args.usage },
    manager.secrets,
  );
  const current = manager.loadRun(runId);
  const counts = gateSummary(current.gates);
  const summary =
    (structured as { summary?: string } | undefined)?.summary ??
    current.phases.at(-1)?.summary ??
    `Delivery completed. Gates approved: ${counts.approved}/${current.gates.length}.`;
  publishRunEvent(
    runId,
    {
      type: "run.completed",
      phaseId: current.phases.at(-1)?.id ?? "release",
      agentId: "aria",
      parentAgentId: null,
      namespace: [],
      payload: {
        summary,
        artifactCount: manifest.files.length,
        complete: manifest.complete,
        artifacts: manifest.files.map((f) => f.path),
      },
    },
    { runDir: dir, secrets: manager.secrets },
  );
  const run = manager.mutateRun(runId, (r) =>
    checkpoint(
      {
        ...r,
        status: "completed",
        artifacts: manifest.files.map((f) => f.path),
        summary,
        currentGateId: null,
        stepIndex: r.phases.length,
        ...(args.usage ? { usage: args.usage } : {}),
        phases: r.phases.map((p) =>
          p.status === "awaiting_approval" || (p.status === "running" && r.gates.find((g) => g.id === p.gateId)?.status === "approved")
            ? { ...p, status: "completed" as const }
            : p,
        ),
      },
      r.phases.at(-1)?.id ?? "release",
      "run_completed",
    ),
  );
  sessions.delete(runId);
  return { run, dir, structuredResponse: structured, artifacts: run.artifacts };
}

/* ------------------------------------------------------------------ */
/* Resume: operator gate decisions                                     */
/* ------------------------------------------------------------------ */

export type ResumeRequest = {
  runId: string;
  gateId?: string;
  decision: "approve" | "reject";
  reviewer?: string;
  note?: string;
  runsRoot?: string;
  env?: Env;
  config?: AgentConfig;
  modelResolver?: ModelResolver;
  autoApprove?: boolean;
  testRunner?: TestRunner;
  targetUrl?: string;
  budget?: Partial<RunBudget>;
  phaseTimeoutMs?: number;
  recursionLimit?: number;
  circuitBreakers?: CircuitBreakerRegistry;
  maxRetries?: number;
};

export async function resumeRunBackground(request: ResumeRequest): Promise<{ run: RunMetadata }> {
  const manager = hydrateManager(managerFor({ title: "", runsRoot: request.runsRoot, env: request.env }), request.runId);
  const run = manager.loadRun(request.runId);
  if (run.status === "completed" || run.status === "failed" || run.status === "dry-run") {
    throw new Error(`Run ${run.runId} is "${run.status}" and accepts no more gate decisions`);
  }
  const pendingGate = gateAwaiting(run, request.gateId ?? run.currentGateId);

  if (request.decision === "approve" && (pendingGate.id.startsWith("G3.") || pendingGate.id === "G4")) {
    const manifest = collectArtifacts(manager.runDir(run.runId), run.runId);
    const blockers = securityGateBlockers(manifest);
    if (blockers.length > 0) {
      manager.appendTrace(run.runId, {
        event: "gate_approval_blocked",
        gateId: pendingGate.id,
        blockers,
      });
      throw Object.assign(
        new Error(`Gate ${pendingGate.id} approval blocked: ${blockers.join(" ")}`),
        { code: "SECURITY_BLOCKED", blockers },
      );
    }
  }

  void resumeRun(request).catch(() => {
    // failRun() persists terminal error and emits run.failed.
  });

  return { run };
}

export async function resumeRun(request: ResumeRequest): Promise<ResumeResult> {
  const manager = hydrateManager(managerFor({ title: "", runsRoot: request.runsRoot, env: request.env }), request.runId);
  const run = manager.loadRun(request.runId);
  if (run.status === "completed" || run.status === "failed" || run.status === "dry-run") {
    throw new Error(`Run ${run.runId} is "${run.status}" and accepts no more gate decisions`);
  }
  const pendingGate = gateAwaiting(run, request.gateId ?? run.currentGateId);

  if (request.decision === "approve" && (pendingGate.id.startsWith("G3.") || pendingGate.id === "G4")) {
    const manifest = collectArtifacts(manager.runDir(run.runId), run.runId);
    const blockers = securityGateBlockers(manifest);
    if (blockers.length > 0) {
      manager.appendTrace(run.runId, {
        event: "gate_approval_blocked",
        gateId: pendingGate.id,
        blockers,
      });
      throw Object.assign(
        new Error(`Gate ${pendingGate.id} approval blocked: ${blockers.join(" ")}`),
        { code: "SECURITY_BLOCKED", blockers },
      );
    }
  }

  if (request.decision === "reject") {
    cancelActiveTestRun(run.runId);
  }

  const decided: GateDecision = {
    decision: request.decision,
    reviewer: request.reviewer?.trim() || "operator",
    note: request.note ?? "",
    at: new Date().toISOString(),
  };
  manager.appendTrace(run.runId, {
    event: "gate_decision_received",
    gateId: pendingGate.id,
    decision: decided.decision,
    reviewer: decided.reviewer,
    note: decided.note,
  });

  const live = sessions.get(run.runId);
  const rework = decided.decision === "reject" && pendingGate.attempt < run.maxGateAttempts;

  if (live) {
    // Persist the decision first, then let LangGraph resume inside the gate node.
    // The gate node replays that decision on resume, so `onGateDecided` treats it
    // as already recorded and only the checkpoint is added here.
    manager.appendTrace(run.runId, {
      event: decided.decision === "approve" ? "gate_approved" : "gate_rejected",
      gateId: pendingGate.id,
      reviewer: decided.reviewer,
      note: decided.note,
      at: decided.at,
    });
    const next = manager.mutateRun(run.runId, (current) => {
      const applied = applyGateDecision(current, pendingGate.id, decided, { rework: decided.decision === "reject" && rework });
      const resolvedPhases = applied.phases.map((phase) =>
        phase.id === pendingGate.phaseId && phase.status === "awaiting_approval" && decided.decision === "approve"
          ? { ...phase, status: "completed" as const }
          : phase,
      );
      // A rejection that will be reworked re-opens the gate immediately, so the
      // next operator review is queued while the phase runs again.
      const gates =
        decided.decision === "reject" && rework
          ? applied.gates.map((gate) =>
              gate.id === pendingGate.id
                ? { ...gate, status: "awaiting_approval" as const, openedAt: new Date().toISOString(), decision: null, decidedAt: null }
                : gate,
            )
          : applied.gates;
      return checkpoint(
        { ...applied, gates, phases: resolvedPhases, status: "running" as const, currentGateId: null },
        pendingGate.phaseId,
        decided.decision === "approve" ? "gate_approved" : "gate_rejected",
        pendingGate.id,
      );
    });
    if (decided.decision === "reject" && !rework) {
      return failRun({
        manager,
        dir: manager.runDir(run.runId),
        runId: run.runId,
        message: `Gate ${pendingGate.id} rejected by ${decided.reviewer}: ${decided.note || "no note"}`,
        gateFailure: true,
      });
    }
    return runFrom({
      req: live.request,
      manager,
      run: next,
      dir: manager.runDir(run.runId),
      entry: { type: "start" },
      predecided: {},
      existingGraph: live.graph,
      resume: resumeCommand(decided),
    });
  }

  return resumeWithoutSession({ manager, run, pendingGate, decided, request, rework });
}

export function cancelRun(input: {
  runId: string;
  actor?: string;
  reason?: string;
  runsRoot?: string;
}): { run: RunMetadata; alreadyTerminal: boolean } {
  const manager = hydrateManager(managerFor({ title: "", runsRoot: input.runsRoot }), input.runId);
  const current = manager.loadRun(input.runId);
  if (current.status === "completed" || current.status === "failed" || current.status === "dry-run") {
    return { run: current, alreadyTerminal: true };
  }

  const controller = activeControllers.get(input.runId);
  if (controller && !controller.signal.aborted) {
    controller.abort(new RunCancelledError(input.reason || `Cancelled by ${input.actor || "operator"}`));
  }
  const cancelledTest = cancelActiveTestRun(input.runId);

  const now = new Date().toISOString();
  const actor = input.actor?.trim() || "operator";
  const reason = redactSecrets(input.reason?.trim() || `Cancelled by ${actor}`, manager.secrets);

  manager.appendTrace(input.runId, {
    event: "run_cancelled",
    actor,
    reason,
    cancelledTestRun: cancelledTest,
    at: now,
  });
  structuredLog("warn", "run_cancelled", { runId: input.runId, actor, cancelledTest }, manager.secrets);

  const updated = manager.mutateRun(input.runId, (r) => {
    const withGates = r.status === "awaiting_approval" || r.currentGateId ? applyRejectedPending(r) : r;
    const phases = withGates.phases.map((p) =>
      p.status === "running" || p.status === "awaiting_approval"
        ? { ...p, status: "rejected" as const, finishedAt: p.finishedAt ?? now }
        : p,
    );
    return checkpoint(
      {
        ...withGates,
        phases,
        status: "failed",
        error: reason,
        currentGateId: null,
        cancelledAt: now,
        cancelledBy: actor,
      },
      withGates.phases[withGates.stepIndex]?.id ?? "cancelled",
      "run_cancelled",
    );
  });

  const dir = manager.runDir(input.runId);
  if (!getRetainedRunEvents(input.runId, { runDir: dir }).terminal) {
    publishRunEvent(
      input.runId,
      {
        type: "run.cancelled",
        phaseId: updated.phases[updated.stepIndex]?.id ?? null,
        agentId: null,
        parentAgentId: null,
        namespace: [],
        payload: {
          actor,
          reason,
          error: reason,
        },
      },
      { runDir: dir, secrets: manager.secrets },
    );
  }

  sessions.delete(input.runId);
  activeControllers.delete(input.runId);
  return { run: updated, alreadyTerminal: false };
}

/**
 * A gate decision arrives with no in-memory session (CLI in a new process, a
 * dev-server restart, an API call after eviction). The persisted RunMetadata is
 * the source of truth, so the remaining phases run on a rebuilt graph: earlier
 * gates are pre-decided from their recorded decisions and the reviewed gate
 * returns the new decision without re-prompting.
 */
async function resumeWithoutSession(args: {
  manager: RunManager;
  run: RunMetadata;
  pendingGate: GateState;
  decided: GateDecision;
  request: ResumeRequest;
  rework: boolean;
}): Promise<ResumeResult> {
  const { manager, pendingGate, decided, request, rework } = args;
  const runId = args.run.runId;
  const dir = manager.runDir(runId);

  if (decided.decision === "reject" && !rework) {
    manager.mutateRun(runId, (current) => applyGateDecision(current, pendingGate.id, decided, { rework: false }));
    return failRun({
      manager,
      dir,
      runId,
      message: `Gate ${pendingGate.id} rejected by ${decided.reviewer}: ${decided.note || "no note"}`,
      gateFailure: true,
    });
  }

  manager.appendTrace(runId, {
    event: decided.decision === "approve" ? "gate_approved" : "gate_rejected",
    gateId: pendingGate.id,
    reviewer: decided.reviewer,
    note: decided.note,
    at: decided.at,
    mode: "rebuilt",
  });
  publishRunEvent(
    runId,
    {
      type: "gate.decided",
      phaseId: pendingGate.phaseId,
      agentId: "aria",
      parentAgentId: null,
      namespace: [],
      payload: {
        gateId: pendingGate.id,
        decision: decided.decision,
        reviewer: decided.reviewer,
        note: decided.note,
      },
    },
    { runDir: dir, secrets: manager.secrets },
  );
  publishRunEvent(
    runId,
    {
      type: "run.resumed",
      phaseId: pendingGate.phaseId,
      agentId: "aria",
      parentAgentId: null,
      namespace: [],
      payload: {
        gateId: pendingGate.id,
        decision: decided.decision,
        reviewer: decided.reviewer,
        mode: "rebuilt",
      },
    },
    { runDir: dir, secrets: manager.secrets },
  );

  let run = manager.mutateRun(runId, (current) => {
    // Record the decision, then re-open the gate for the graph to consume.
    const recorded = checkpoint(
      applyGateDecision(current, pendingGate.id, decided, { rework }),
      pendingGate.phaseId,
      decided.decision === "approve" ? "gate_approved" : "gate_rejected",
      pendingGate.id,
    );
    const gates = recorded.gates.map((gate) =>
      gate.id === pendingGate.id
        ? {
            ...gate,
            attempt: rework ? gate.attempt + 1 : gate.attempt,
            // Stay approved: the replayed graph answers this gate from the
            // predecided map instead of opening it again.
            status: rework ? ("awaiting_approval" as const) : ("approved" as const),
            decision: rework ? null : gate.decision,
            decidedAt: rework ? null : gate.decidedAt,
            openedAt: rework ? new Date().toISOString() : gate.openedAt,
          }
        : gate,
    );
    return {
      ...recorded,
      gates,
      status: "running" as const,
      currentGateId: null,
      phases: recorded.phases.map((phase) =>
        phase.id === pendingGate.phaseId
          ? { ...phase, status: rework ? ("running" as const) : decided.decision === "approve" ? ("completed" as const) : ("rejected" as const) }
          : phase,
      ),
    };
  });

  const gatePhaseIndex = run.phases.findIndex((p) => p.id === pendingGate.phaseId);
  const gatePosition = (id: string) => {
    const gate = run.gates.find((g) => g.id === id);
    return gate ? run.phases.findIndex((p) => p.id === gate.phaseId) : Number.MAX_SAFE_INTEGER;
  };
  const reviewedPosition = gatePosition(pendingGate.id);
  const predecided: Record<string, GateDecision> = {};
  for (const gate of run.gates) {
    // The graph replays from the phase *before* the reviewed gate, so any gate
    // at or before that point has already had its decision applied to run.json.
    if (gate.id !== pendingGate.id && gate.decision && gatePosition(gate.id) < reviewedPosition) {
      predecided[gate.id] = gate.decision;
    }
  }
  if (!rework) {
    // The operator's decision answers the reviewed gate on the replayed path.
    predecided[pendingGate.id] = decided;
  }

  const entry: GraphEntry = rework
    ? { type: "phase", phaseId: pendingGate.phaseId }
    : nextPhaseEntry(run, gatePhaseIndex);

  // Phases before the entry are history; mark them completed so the console
  // and the playbook do not show them as pending.
  const entryIndex = entry.type === "phase" ? run.phases.findIndex((p) => p.id === entry.phaseId) : 0;
  run = manager.mutateRun(runId, (current) => ({
    ...current,
    phases: current.phases.map((phase, index) =>
      index < entryIndex && phase.status === "pending" ? { ...phase, status: "completed" as const } : phase,
    ),
    stepIndex: Math.max(0, entryIndex),
  }));

  const req: RunRequest = {
    title: run.title,
    requestType: run.requestType,
    iterations: run.iterations,
    runId,
    runsRoot: request.runsRoot,
    env: request.env,
    config: request.config,
    modelResolver: request.modelResolver,
    autoApprove: request.autoApprove ?? run.autoApprove,
    testRunner: request.testRunner,
    targetUrl: request.targetUrl,
    budget: request.budget ?? run.budget,
    phaseTimeoutMs: request.phaseTimeoutMs,
    recursionLimit: request.recursionLimit,
    circuitBreakers: request.circuitBreakers,
    maxRetries: request.maxRetries,
  };
  manager.appendTrace(runId, {
    event: "run_resumed",
    gateId: pendingGate.id,
    decision: decided.decision,
    reviewer: decided.reviewer,
    mode: "rebuilt",
  });
  return runFrom({ req, manager, run, dir, entry, predecided });
}

function nextPhaseEntry(run: RunMetadata, gatePhaseIndex: number): GraphEntry {
  const next = run.phases[gatePhaseIndex + 1];
  if (next) return { type: "phase", phaseId: next.id };
  // Approved the last gate: the graph ends, so surface completion directly.
  const last = run.phases.at(-1);
  return last ? { type: "phase", phaseId: last.id } : { type: "start" };
}

/* ------------------------------------------------------------------ */
/* Inspection helpers                                                  */
/* ------------------------------------------------------------------ */

