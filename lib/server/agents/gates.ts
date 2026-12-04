// SDLC gate plan for a delivery run.
//
// The phases and gate identifiers mirror the scripted workflow in
// lib/server/workflow.ts (G1 Requirements, G2 Design, G3.n Iteration exit,
// G4 Go/No-Go) so the console and the 3D office describe the same lifecycle.
// Gates pause the LangGraph run; nothing here performs I/O.
import { CORE_ARTIFACT_KINDS, type GateState, type PhaseState } from "./schemas";

export type PhasePlan = {
  id: string;
  label: string;
  /** Gate evaluated *after* this phase produced its artifacts, or null. */
  gateId: string | null;
  /** Agent that owns the phase (drives the phase prompt). */
  owner: string;
  /** Artefact kinds the phase is expected to write. */
  produces: string[];
  /** Artefact kinds that must exist before its gate can be approved. */
  requires: string[];
  /** One-line instruction appended to the phase prompt. */
  guide: string;
};

export type GatePlan = {
  id: string;
  name: string;
  phaseId: string;
  criteria: string[];
  requires: string[];
};

export const GATE_DEFINITIONS: Record<string, { name: string; criteria: string[] }> = {
  G1: {
    name: "Requirements Review",
    criteria: ["Given/When/Then acceptance criteria", "one test per criterion", "scope frozen"],
  },
  G2: {
    name: "Design Review",
    criteria: ["NFRs covered", "threat model", "backward-compatible data"],
  },
  G4: {
    name: "Go / No-Go",
    criteria: ["staging regression green", "rollback rehearsed", "sign-off"],
  },
};

export function iterationGateId(iteration: number): string {
  return `G3.${iteration}`;
}

export function formatGateId(id: string): string {
  return id.replace(/\s+/g, "").toUpperCase();
}

/** Stable, append-only phase/gate plan for a run of `iterations` iterations. */
export function buildGatePlan(iterations: number): { phases: PhasePlan[]; gates: GatePlan[] } {
  const phases: PhasePlan[] = [
    {
      id: "intake",
      label: "Intake",
      gateId: null,
      owner: "bima",
      produces: [],
      requires: [],
      guide: "Check the request is clear and in scope; state the plan for the delivery.",
    },
    {
      id: "requirements",
      label: "Requirements baseline",
      gateId: "G1",
      owner: "ayu",
      produces: ["requirements", "acceptance-criteria"],
      requires: ["requirements", "acceptance-criteria"],
      guide:
        "Write `requirements.json` (kind=requirements) and `acceptance-criteria.json` (kind=acceptance-criteria) with one Given/When/Then criterion and a data-testid per criterion.",
    },
    {
      id: "design",
      label: "Architecture & design",
      gateId: "G2",
      owner: "rangga",
      produces: ["architecture"],
      requires: ["architecture"],
      guide:
        "Write `architecture.json` (kind=architecture) with components, at least one ADR and the non-functional requirements you are covering.",
    },
  ];

  for (let n = 1; n <= iterations; n += 1) {
    phases.push({
      id: `iteration-${n}`,
      label: `Iteration ${n} · Test (RED) → Build (GREEN) → Verify → Security`,
      gateId: iterationGateId(n),
      owner: "fajar",
      produces: ["test-results", "security-findings"],
      requires: ["test-results", "security-findings"],
      guide:
        `Author the Playwright tests for iteration ${n} first (RED), then implement (GREEN) and verify. ` +
        `Write \`test-results-${n}.json\` (kind=test-results, iteration=${n}, tddVerified=true) and ` +
        `\`security-findings-${n}.json\` (kind=security-findings).`,
    });
  }

  phases.push({
    id: "release",
    label: "Release & operate",
    gateId: "G4",
    owner: "dewa",
    produces: ["phase-output"],
    requires: ["phase-output"],
    guide:
      "Write `phase-output.json` (kind=phase-output) summarising the release readiness and the next phase, then return the final PhaseOutput.",
  });

  const gates: GatePlan[] = phases
    .filter((p): p is PhasePlan & { gateId: string } => p.gateId !== null)
    .map((p) => {
      const definition = GATE_DEFINITIONS[p.gateId] ?? iterationGateDefinition(p.gateId);
      return { id: p.gateId, name: definition.name, phaseId: p.id, criteria: definition.criteria, requires: p.requires };
    });

  return { phases, gates };
}

function iterationGateDefinition(gateId: string): { name: string; criteria: string[] } {
  const n = gateId.replace(/^G3\./, "");
  return {
    name: `Iteration ${n} Exit`,
    criteria: ["tests green", "no Sev-1/2 defects", "security clean"],
  };
}

export function initialGates(iterations: number): GateState[] {
  const { gates } = buildGatePlan(iterations);
  return gates.map((gate) => ({
    id: gate.id,
    name: gate.name,
    phaseId: gate.phaseId,
    attempt: 1,
    status: "pending",
    criteria: gate.criteria,
    requires: gate.requires,
    openedAt: null,
    decidedAt: null,
    reviewedAttempt: null,
    decision: null,
    history: [],
  }));
}

export function initialPhases(iterations: number): PhaseState[] {
  const { phases } = buildGatePlan(iterations);
  return phases.map((phase) => ({
    id: phase.id,
    label: phase.label,
    gateId: phase.gateId,
    status: "pending",
    startedAt: null,
    finishedAt: null,
    artifacts: [],
  }));
}

/** Artefact kinds present in a list of written paths/artifacts. */
export function artifactKinds(written: Iterable<string>, kinds: string[] = [...CORE_ARTIFACT_KINDS]): Set<string> {
  const present = new Set<string>();
  for (const entry of written) {
    for (const kind of kinds) {
      if (present.has(kind)) continue;
      if (entry === kind || entry.includes(`${kind}.json`) || entry.startsWith(`${kind}-`) || entry.includes(`/${kind}/`)) {
        present.add(kind);
      }
    }
  }
  return present;
}

/** Artefact kinds a gate still waits for, given what the run has written. */
export function missingRequirements(gate: GateState, written: Iterable<string>): string[] {
  const present = artifactKinds(written, gate.requires.length ? gate.requires : [...CORE_ARTIFACT_KINDS]);
  return gate.requires.filter((kind) => !present.has(kind));
}

export function activeGate(run: { gates: GateState[]; currentGateId: string | null }): GateState | null {
  if (!run.currentGateId) return null;
  return run.gates.find((g) => g.id === run.currentGateId) ?? null;
}

export function awaitingGates(gates: GateState[]): GateState[] {
  return gates.filter((g) => g.status === "awaiting_approval");
}

export function allGatesApproved(gates: GateState[]): boolean {
  return gates.every((g) => g.status === "approved");
}

export function gateSummary(gates: GateState[]): { approved: number; pending: number; awaiting: number; rejected: number } {
  return {
    approved: gates.filter((g) => g.status === "approved").length,
    pending: gates.filter((g) => g.status === "pending").length,
    awaiting: gates.filter((g) => g.status === "awaiting_approval").length,
    rejected: gates.filter((g) => g.status === "rejected").length,
  };
}
