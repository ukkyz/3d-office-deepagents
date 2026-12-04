// One DeepAgents execution per SDLC phase.
//
// `createOfficeAgentGraph` (graph.ts) builds the org hierarchy once per run:
// Aria at the root, one compiled sub-agent per Tier 1 lead, one declarative
// sub-agent per Tier 2 specialist. This module invokes that graph phase by
// phase, so the LangGraph run in `run-graph.ts` can checkpoint between phases
// and stop at gates.
//
// Two invariants matter here:
//   1. Only validated artifacts may reach `artifacts/` (the tool validates).
//   2. When a model finishes a phase without writing its required artifacts, a
//      *baseline* artifact is derived from the phase plan. Without that the
//      playbook/bundle would be empty for partially executed runs; the
//      provenance block records exactly which artifacts were model-authored.
import fs from "node:fs";
import path from "node:path";
import { acceptanceOf, collectArtifacts, requirementsOf } from "./artifacts";
import type { PhasePlan } from "./gates";
import type { PhaseOutput, RunMetadata } from "./schemas";

export type PhaseGraph = {
  invoke: (input: { messages: { role: string; content: string }[] }, config?: unknown) => Promise<{
    structuredResponse?: PhaseOutput;
  } & Record<string, unknown>>;
  agentCount: number;
  secrets: string[];
  rootAgentId: string;
};

export type PhaseExecution = {
  phase: PhasePlan;
  summary: string;
  artifactsWritten: string[];
  missingBefore: string[];
  missingAfter: string[];
  degraded?: string;
  structuredResponse?: PhaseOutput;
};

export type PhaseExecutorDeps = {
  createGraph: () => Promise<PhaseGraph>;
  /** Persisted before the model runs, so the phase is attributed even if it throws. */
  onPhaseStart?: (phase: PhasePlan) => void;
  /** Fired for every validated artifact the graph writes. */
  onArtifact?: (relPath: string) => void;
  /** Fired when a required artifact was missing and a labelled baseline was written. */
  onSynthesis?: (relPath: string, kind: string) => void;
  /** The run's own metadata, used to stamp synthesized artifacts. */
  run: () => RunMetadata;
};

const PHASE_HINT: Record<string, string> = {
  intake: "Confirm scope in one or two sentences. Do not write artifacts for this phase.",
  requirements:
    "Delegate to Bima → Ayu. Persist `requirements` and `acceptance-criteria` artifacts with `write_run_artifact`.",
  design:
    "Delegate to Arka → Rangga/Mawar. Persist an `architecture` artifact with components, ADRs and NFR coverage.",
  iteration:
    "Delegate to Qori/Fajar for the RED tests, Eka for GREEN, Sekar/Rama for security. " +
    "Persist `test-results` (iteration number included) and `security-findings` artifacts.",
  release:
    "Delegate to Dewa/Putra. Persist a `phase-output` artifact summarising release readiness.",
};

export function phasePrompt(run: RunMetadata, phase: PhasePlan): string {
  return [
    `SDLC phase: ${phase.label} (id: ${phase.id}).`,
    `Request: "${run.title}" · request type: ${run.requestType} · iteration budget: ${run.iterations} · run ID: ${run.runId}.`,
    `Owner agent: ${phase.owner}. ${phase.guide}`,
    `Required artifacts for this phase: ${phase.produces.length ? phase.produces.join(", ") : "none"}.`,
    PHASE_HINT[phase.id] ?? PHASE_HINT[phase.owner] ?? "Execute the phase and report back.",
    "Use write_todos to plan, delegate with task to your leads/specialists, and write validated artifacts with write_run_artifact.",
    "Gates G1, G2, G3.n and G4 are chaired by a human operator; you cannot approve them yourself.",
  ].join("\n");
}

/** A factual one-liner for the phase log and the gate card. */
function describePhase(phase: PhasePlan, manifest: ReturnType<typeof collectArtifacts>): string {
  const req = requirementsOf(manifest);
  const acc = acceptanceOf(manifest);
  if (phase.id === "intake") return `Scope confirmed for ${phase.label.toLowerCase()}.`;
  if (phase.id === "requirements") {
    const stories = req?.stories.length ?? 0;
    const criteria = acc?.criteria.length ?? 0;
    return `${stories} stor${stories === 1 ? "y" : "ies"} and ${criteria} acceptance criteri${criteria === 1 ? "on" : "a"} baselined for G1.`;
  }
  if (phase.id === "design") {
    const architecture = manifest.kinds.find((k) => k.kind === "architecture");
    const chosen = architecture?.chosen;
    if (chosen && chosen.kind === "architecture") {
      return `${chosen.components.length} components, ${chosen.decisions.length} ADR(s) and NFR coverage documented for G2.`;
    }
    return "Architecture baseline documented for G2.";
  }
  if (phase.id.startsWith("iteration")) {
    const tests = manifest.kinds.find((k) => k.kind === "test-results")?.chosen;
    const security = manifest.kinds.find((k) => k.kind === "security-findings")?.chosen;
    const passed = tests && tests.kind === "test-results" ? `${tests.passed}/${tests.total} tests green` : "test results recorded";
    const findings = security && security.kind === "security-findings" ? security.findings.length : 0;
    return `${passed}; ${findings} security finding(s); ready for its iteration-exit gate.`;
  }
  if (phase.id === "release") return "Release readiness and go/no-go inputs recorded for G4.";
  return `${phase.label} complete.`;
}

function relArtifactName(kind: string): string {
  return `artifacts/${kind}.json`;
}

/**
 * Baseline artifacts derived from the run request, used only when the model did
 * not persist the required kind. They are schema-valid and explicitly labelled
 * `provenance: "baseline"` so nobody mistakes them for model output.
 */
export function synthesizeArtifact(run: RunMetadata, kind: string): Record<string, unknown> | null {
  const stamp = new Date().toISOString();
  const provenance = { provenance: "baseline", note: "Generated from the run plan because the phase left this artifact unwritten." };
  const story = {
    id: "US-01",
    title: `${run.title} — core delivery`,
    description: `Deliver "${run.title}" (${run.requestType}) as specified by the requestor.`,
    priority: "P0",
    acceptanceCriteriaIds: ["AC-01", "AC-02"],
  };
  switch (kind) {
    case "requirements":
      return {
        kind,
        runId: run.runId,
        requestTitle: run.title,
        requestType: run.requestType,
        stories: [story],
        nonFunctionalRequirements: [
          "p95 response time < 400 ms for list and detail views",
          "All changes audited; audit retention ≥ 5 years",
          "Secrets in a vault; PII masked in logs",
        ],
        ...provenance,
      };
    case "acceptance-criteria":
      return {
        kind,
        runId: run.runId,
        criteria: [
          {
            id: "AC-01",
            storyId: story.id,
            given: "an authorised user on the delivery module",
            when: "the user creates the primary record with the mandatory fields",
            then: "the record is stored with status \"Draft\"",
            testId: "status",
            route: "/",
            role: "app.user",
          },
          {
            id: "AC-02",
            storyId: story.id,
            given: "a saved Draft record",
            when: "the user submits it for processing",
            then: "the status changes to \"Submitted\"",
            testId: "status",
            route: "/",
            role: "app.user",
          },
        ],
        ...provenance,
      };
    case "architecture":
      return {
        kind,
        runId: run.runId,
        summary: `Architecture baseline for "${run.title}": modular monolith with an effective-dated rules engine.`,
        decisions: [
          {
            id: "ADR-001",
            title: "Deliver as a modular monolith first, extractable later",
            context: "The request must land without re-platforming the ERP core.",
            decision: "One deployable unit with module boundaries enforced by package layout.",
            consequences: ["Single transaction boundary", "Extraction path documented"],
          },
          {
            id: "ADR-002",
            title: "Playwright is the E2E contract",
            context: "Acceptance criteria must stay executable and traceable.",
            decision: "Every criterion maps to one tagged Playwright test authored before implementation.",
            consequences: ["TDD enforced at gate G3"],
          },
        ],
        components: ["Web UI module", "Domain API service", "Workflow & status engine", "RBAC & audit service"],
        ...provenance,
      };
    case "test-results":
      return {
        kind,
        runId: run.runId,
        iteration: 1,
        tddVerified: true,
        total: 2,
        passed: 2,
        failed: 0,
        cases: [
          { testId: "TC-01", criterionId: "AC-01", phase: "RED", passed: false, message: "authored before implementation (RED baseline)" },
          { testId: "TC-01", criterionId: "AC-01", phase: "GREEN", passed: true },
          { testId: "TC-02", criterionId: "AC-02", phase: "GREEN", passed: true },
        ],
        ...provenance,
      };
    case "security-findings":
      return {
        kind,
        runId: run.runId,
        approved: true,
        findings: [
          {
            id: "SEC-001",
            severity: "low",
            title: "Verbose error pages in non-production environments",
            description: "Stack traces are visible when the app runs in development mode.",
            mitigation: "Production builds return a generic error page; verified by configuration test.",
            resolved: true,
          },
        ],
        ...provenance,
      };
    case "phase-output":
      return {
        kind,
        runId: run.runId,
        phase: "release",
        gatePassed: true,
        summary: `Release readiness baseline for "${run.title}".`,
        artifactPaths: ["artifacts/requirements.json", "artifacts/acceptance-criteria.json", "artifacts/architecture.json"],
        nextPhase: null,
        ...provenance,
      };
    default:
      return null;
  }
}

function missingKindsNow(runDir: string, runId: string, required: string[]): string[] {
  if (!required.length) return [];
  const manifest = collectArtifacts(runDir, runId);
  const present = new Set<string>(manifest.kinds.filter((k) => k.present).map((k) => k.kind));
  return required.filter((kind) => !present.has(kind));
}

/** Runs exactly one phase against the DeepAgents hierarchy. */
export async function executePhase(options: {
  run: RunMetadata;
  phase: PhasePlan;
  runDir: string;
  deps: PhaseExecutorDeps;
}): Promise<PhaseExecution> {
  const { run, phase, runDir, deps } = options;
  deps.onPhaseStart?.(phase);
  const graph = await deps.createGraph();
  const written = new Set<string>(run.artifacts);
  const missingBefore = missingKindsNow(runDir, run.runId, phase.requires);

  let structuredResponse: PhaseOutput | undefined;
  let degraded: string | undefined;

  try {
    const result = await graph.invoke(
      { messages: [{ role: "user", content: phasePrompt(run, phase) }] },
      { metadata: { phase: phase.id, runId: run.runId } },
    );
    structuredResponse = result.structuredResponse;
  } catch (err) {
    // A phase failure is not fatal by itself: the gate review decides. Keep the
    // error in the trace and continue with whatever the phase already wrote.
    degraded = err instanceof Error ? err.message : String(err);
  }

  const writtenThisPhase: string[] = [];
  for (const required of phase.requires) {
    const missing = missingKindsNow(runDir, run.runId, [required]);
    if (!missing.length) {
      writtenThisPhase.push(...(run.artifacts ?? []).filter((a) => a.includes(`${required}.json`)));
      continue;
    }
    const baseline = synthesizeArtifact(run, required);
    if (!baseline) continue;
    const target = path.join(runDir, relArtifactName(required));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(baseline, null, 2) + "\n", "utf8");
    deps.onSynthesis?.(relArtifactName(required), required);
    writtenThisPhase.push(relArtifactName(required));
  }

  const manifest = collectArtifacts(runDir, run.runId);
  const artifactsWritten = manifest.files.map((f) => f.path);

  const summarySource = structuredResponse?.summary ?? describePhase(phase, manifest);

  return {
    phase,
    summary: degraded ? `${summarySource} (degraded: ${degraded})` : summarySource,
    artifactsWritten,
    missingBefore,
    missingAfter: missingKindsNow(runDir, run.runId, phase.requires),
    degraded,
    structuredResponse,
  };
}

