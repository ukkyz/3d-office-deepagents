// Phase 4: the gated delivery graph.
//
// A small LangGraph state machine drives the SDLC phases of one run:
//
//   intake → requirements → [G1] → design → [G2] → iteration-N → [G3.n] … → release → [G4] → END
//
// Aria (the DeepAgents hierarchy) executes each phase via `runPhase`; the gate
// nodes call LangGraph `interrupt()`. With a checkpointer and a stable
// `thread_id` (= runId) the graph suspends *inside* the gate node, the run
// controller persists `awaiting_approval` plus the interrupt to `run.json`, and
// an operator decision resumes with this run's Command (`resumeCommand`).
//
// Rejections route the graph back to the gate's phase (rework) while the review
// budget lasts; when it is exhausted the graph ends in the `fail` node.
//
// Gate *state* deliberately lives in the application's `RunMetadata` (persisted
// in run.json) rather than in graph state, so a decision is still valid after a
// process restart. For a run with no live checkpoint (CLI in a new process) the
// controller re-compiles the graph with `entry` + `predecided`, which replays
// only the phases that have not run yet.
import {
  Annotation,
  Command,
  END,
  MemorySaver,
  START,
  StateGraph,
  interrupt,
  type BaseCheckpointSaver,
} from "@langchain/langgraph";
import type { GateDecision, GateState, PhaseState, RunMetadata } from "./schemas";

export type GateInterruptPayload = {
  kind: "gate";
  gateId: string;
  gateName: string;
  phaseId: string;
  attempt: number;
  runId: string;
  runTitle: string;
  criteria: string[];
  requires: string[];
  /** Required artifact kinds still missing when the gate opened. */
  missingArtifacts: string[];
  /** Human-readable phase summary (what the operator reviews). */
  summary: string;
  artifacts: string[];
  warnings?: string[];
  blockers?: string[];
};

export type GateInterruptDecision = {
  decision: "approve" | "reject";
  reviewer: string;
  note: string;
  at: string;
};

export type PhaseStepResult = {
  summary?: string;
};

/** The summary a phase produced, keyed by phase id (used for the gate summary). */
export type PhaseSummaries = Record<string, string>;

export type GraphEntry =
  | { type: "start" }
  | { type: "phase"; phaseId: string }
  | { type: "gate"; gateId: string };

export type GatedRunGraphOptions = {
  run: RunMetadata;
  /** Executes one phase (plan index) against the DeepAgents hierarchy. */
  runPhase: (step: number, phase: PhaseState) => Promise<PhaseStepResult | void>;
  /** Human-readable summary of the phase a gate belongs to (falls back to a label). */
  gateSummary?: (phaseId: string) => string | undefined;
  /** Optional warnings & security blockers evaluated when a gate opens. */
  gateDiagnostics?: (gateId: string) => { warnings: string[]; blockers: string[] };
  onGateOpened?: (payload: GateInterruptPayload) => void;
  onGateDecided?: (gateId: string, decision: GateInterruptDecision) => void;
  onPhase?: (step: number, phase: PhaseState, status: "running" | "completed") => void;
  /** Decisions already taken outside a live checkpoint (resume / auto-approve). */
  predecided?: Record<string, GateInterruptDecision>;
  /** Approve every gate that has no recorded decision (headless runs). */
  autoApprove?: boolean;
  /** Maximum number of reviews per gate; the last one may not be rejected. */
  maxGateAttempts?: number;
  checkpointer?: BaseCheckpointSaver;
  entry?: GraphEntry;
};

const RunGraphState = Annotation.Root({
  runId: Annotation<string>({ reducer: (_a, b) => b, default: () => "" }),
  step: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  phaseId: Annotation<string>({ reducer: (_a, b) => b, default: () => "" }),
  /** Review number of the gate currently open (1-based). */
  attempt: Annotation<number>({ reducer: (_a, b) => b, default: () => 1 }),
  lastGateId: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  lastDecision: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  failed: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
});

type RunGraphStateValue = {
  runId: string;
  step: number;
  phaseId: string;
  attempt: number;
  lastGateId: string | null;
  lastDecision: string | null;
  failed: string | null;
};

export function orderedSteps(run: Pick<RunMetadata, "phases" | "gates">): {
  step: number;
  phase: PhaseState;
  gate: GateState | null;
}[] {
  return run.phases.map((phase, step) => ({
    step,
    phase,
    gate: phase.gateId ? run.gates.find((g) => g.id === phase.gateId) ?? null : null,
  }));
}

export function gatePayload(run: RunMetadata, gate: GateState, summary: string, missing: string[]): GateInterruptPayload {
  const phase = run.phases.find((p) => p.id === gate.phaseId);
  return {
    kind: "gate",
    gateId: gate.id,
    gateName: gate.name,
    phaseId: gate.phaseId,
    attempt: gate.attempt,
    runId: run.runId,
    runTitle: run.title,
    criteria: gate.criteria,
    requires: gate.requires,
    missingArtifacts: missing,
    summary,
    artifacts: phase?.artifacts ?? [],
  };
}

function isDecision(value: unknown): value is GateInterruptDecision {
  if (!value || typeof value !== "object") return false;
  const d = value as Record<string, unknown>;
  return (d.decision === "approve" || d.decision === "reject") && typeof d.reviewer === "string";
}

export function normalizeDecision(decision: GateDecision): GateInterruptDecision {
  return {
    decision: decision.decision,
    reviewer: decision.reviewer || "operator",
    note: decision.note ?? "",
    at: decision.at || new Date().toISOString(),
  };
}

export function createGatedRunGraph(options: GatedRunGraphOptions) {
  const checkpointer = options.checkpointer ?? new MemorySaver();
  const maxAttempts = Math.max(1, options.maxGateAttempts ?? options.run.maxGateAttempts ?? 3);
  const steps = orderedSteps(options.run);
  if (!steps.length) throw new Error("run has no phases to execute");

  const predecided: Record<string, GateInterruptDecision> = { ...(options.predecided ?? {}) };
  const graph = new StateGraph(RunGraphState);
  const nodeId = (kind: "phase" | "gate", step: number, id: string) => `${kind}-${step}-${id}`;

  for (const { step, phase, gate } of steps) {
    graph.addNode(nodeId("phase", step, phase.id), async () => {
      options.onPhase?.(step, phase, "running");
      await options.runPhase(step, phase);
      options.onPhase?.(step, phase, "completed");
      return { runId: options.run.runId, step, phaseId: phase.id };
    });

    if (!gate) continue;
    graph.addNode(nodeId("gate", step, gate.id), async (state: RunGraphStateValue) => {
      // Order matters: a recorded decision (operator resume, rebuilt graph,
      // auto-approve) must win before the gate is announced as open.
      let decision = predecided[gate.id];
      if (decision) {
        delete predecided[gate.id];
        options.onGateDecided?.(gate.id, decision);
      } else if (options.autoApprove) {
        decision = { decision: "approve", reviewer: "auto-approve", note: "auto-approved", at: new Date().toISOString() };
        options.onGateDecided?.(gate.id, decision);
      } else {
        const summary = options.gateSummary?.(phase.id) ?? `Phase "${phase.label}" complete.`;
        const diag = options.gateDiagnostics?.(gate.id);
        const payload: GateInterruptPayload = {
          ...gatePayload(options.run, { ...gate, attempt: state.attempt ?? gate.attempt }, summary, []),
          ...(diag?.warnings?.length ? { warnings: diag.warnings } : {}),
          ...(diag?.blockers?.length ? { blockers: diag.blockers } : {}),
        };
        options.onGateOpened?.(payload);
        const resumed: unknown = interrupt(payload);
        decision = isDecision(resumed)
          ? resumed
          : { decision: "approve", reviewer: "auto-approve", note: "", at: new Date().toISOString() };
        options.onGateDecided?.(gate.id, decision);
      }
      if (decision.decision === "approve") {
        return { step, phaseId: phase.id, lastGateId: gate.id, lastDecision: "approve", attempt: 1 };
      }
      // Rehearsal: a rejection sends the phase back to rework while review n < max.
      return { step, phaseId: phase.id, lastGateId: gate.id, lastDecision: "reject", attempt: (state.attempt ?? 1) + 1 };
    });
  }

  const entry = options.entry ?? { type: "start" };
  const entryNode = (() => {
    if (entry.type === "phase") {
      const match = steps.find((s) => s.phase.id === entry.phaseId);
      if (!match) throw new Error(`unknown phase "${entry.phaseId}"`);
      return nodeId("phase", match.step, match.phase.id);
    }
    if (entry.type === "gate") {
      const match = steps.find((s) => s.gate?.id === entry.gateId);
      if (!match || !match.gate) throw new Error(`unknown gate "${entry.gateId}"`);
      return nodeId("gate", match.step, match.gate.id);
    }
    return nodeId("phase", steps[0].step, steps[0].phase.id);
  })();

  // Every node the graph can ever route to, declared as an explicit `ends` so
  // LangGraph's reachability check passes when the entry is a later phase.
  const allNodes = steps.flatMap(({ step, phase, gate }) => [
    nodeId("phase", step, phase.id),
    ...(gate ? [nodeId("gate", step, gate.id)] : []),
  ]);

  graph.addNode("fail", async (state: RunGraphStateValue) => ({
    failed: `Gate ${state.lastGateId ?? "?"} rejected after ${state.attempt ?? maxAttempts} review(s)`,
  }));
  graph.addEdge("fail" as never, END);

  graph.addNode(
    "entry",
    async () => ({ runId: options.run.runId }),
    { ends: [...new Set([entryNode, ...allNodes])] } as never,
  );
  graph.addEdge(START as never, "entry" as never);
  graph.addConditionalEdges(
    "entry" as never,
    (() => entryNode) as never,
    Object.fromEntries([...new Set([entryNode, ...allNodes])].map((name) => [name, name])) as never,
  );

  steps.forEach(({ step, phase, gate }, index) => {
    const phaseNode = nodeId("phase", step, phase.id);
    const next = steps[index + 1];
    if (!gate) {
      graph.addEdge(phaseNode as never, (next ? nodeId("phase", next.step, next.phase.id) : END) as never);
      return;
    }
    const gateNode = nodeId("gate", step, gate.id);
    graph.addEdge(phaseNode as never, gateNode as never);
    const pathMap: Record<string, string> = { [phaseNode]: phaseNode, fail: "fail" };
    if (next) pathMap[nodeId("phase", next.step, next.phase.id)] = nodeId("phase", next.step, next.phase.id);
    else pathMap[END] = END;
    const nextTarget = next ? nodeId("phase", next.step, next.phase.id) : END;
    graph.addConditionalEdges(
      gateNode as never,
      ((state: RunGraphStateValue) => {
        if (state.lastDecision !== "reject") return nextTarget;
        return (state.attempt ?? 1) > maxAttempts ? "fail" : phaseNode;
      }) as never,
      pathMap as never,
    );
  });

  return graph.compile({ checkpointer });
}

export type CompiledGatedRunGraph = ReturnType<typeof createGatedRunGraph>;

export function threadConfig(
  runId: string,
  options: { recursionLimit?: number } = {},
): { configurable: { thread_id: string }; recursionLimit: number } {
  const limit = options.recursionLimit ?? (Number(process.env.DEEPAGENTS_RECURSION_LIMIT) || 50);
  return { configurable: { thread_id: runId }, recursionLimit: limit };
}

/** Resume payload for a checkpointed gate. Cast keeps the generic graph typing local. */
export function resumeCommand(decision: GateDecision): Command {
  return new Command({ resume: normalizeDecision(decision) }) as Command;
}

export function extractInterrupt(result: unknown): GateInterruptPayload | null {
  const interrupts = (result as { __interrupt__?: { value?: unknown }[] } | null)?.__interrupt__;
  if (!Array.isArray(interrupts) || !interrupts.length) return null;
  const value = interrupts[0]?.value;
  if (!value || typeof value !== "object") return null;
  const payload = value as Record<string, unknown>;
  if (payload.kind !== "gate" || typeof payload.gateId !== "string") return null;
  return payload as unknown as GateInterruptPayload;
}

export function isFailed(result: unknown): string | null {
  const failed = (result as { failed?: unknown } | null)?.failed;
  return typeof failed === "string" && failed ? failed : null;
}
