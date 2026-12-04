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
import { acceptanceOf, collectArtifacts, requirementsOf, securityOf } from "./artifacts";
import { StreamChunkNormalizer, type UnsequencedRunEvent } from "./events";
import type { PhasePlan } from "./gates";
import { buildPlaybook, persistPlaybook } from "./playbook";
import {
  ArtifactSchema,
  SecurityFindingsArtifactSchema,
  TestResultsArtifactSchema,
  type PhaseOutput,
  type RunMetadata,
} from "./schemas";
import { buildSecurityArtifact } from "./security";
import { createTestRunner, type TestExecutionResult, type TestRunner } from "./test-runner";

export type PhaseGraph = {
  invoke: (input: { messages: { role: string; content: string }[] }, config?: unknown) => Promise<{
    structuredResponse?: PhaseOutput;
  } & Record<string, unknown>>;
  stream?: (
    input: { messages: { role: string; content: string }[] },
    config?: unknown,
  ) => Promise<AsyncIterable<unknown>>;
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
  /** Fired when TDD RED-before-GREEN verification concludes (e.g. false if green-first). */
  onTddCheck?: (info: { iteration: number; tddVerified: boolean; reason?: string }) => void;
  /** Fired when real test execution was unavailable or errored. */
  onTestUnavailable?: (info: { iteration: number; status: string; reason: string }) => void;
  /** Phase 9: Fired for normalized live stream events emitted during phase execution. */
  onStreamEvent?: (event: UnsequencedRunEvent) => void;
  /** The run's own metadata, used to stamp synthesized artifacts. */
  run: () => RunMetadata;
  /** Optional test runner override (for tests or configured local/docker substrate). */
  testRunner?: TestRunner;
  targetUrl?: string;
  callbacks?: unknown[];
  recursionLimit?: number;
  signal?: AbortSignal;
  phaseTimeoutMs?: number;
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
    const passed =
      tests && tests.kind === "test-results"
        ? tests.provenance === "execution unavailable" || tests.executed === false
          ? "test execution unavailable (0 tests run)"
          : `${tests.passed}/${tests.total} tests green (tddVerified=${tests.tddVerified})`
        : "test results recorded";
    const findings = security && security.kind === "security-findings" ? security.findings.length : 0;
    return `${passed}; ${findings} security finding(s); ready for its iteration-exit gate.`;
  }
  if (phase.id === "release") return "Release readiness and go/no-go inputs recorded for G4.";
  return `${phase.label} complete.`;
}

function relArtifactName(kind: string): string {
  return `artifacts/${kind}.json`;
}

function parseIterationNumber(phaseId: string): number {
  const m = /^iteration-(\d+)$/.exec(phaseId);
  return m ? Math.max(1, Number(m[1])) : 1;
}

function ensureSpecForIteration(run: RunMetadata, runDir: string): string {
  const playbook = buildPlaybook({ run, runDir });
  const written = persistPlaybook(runDir, playbook);
  return path.relative(runDir, written.spec).replace(/\\/g, "/");
}

function combinedOutputText(red?: TestExecutionResult | null, green?: TestExecutionResult | null): string {
  const parts: string[] = [];
  for (const res of [red, green]) {
    if (!res) continue;
    if (res.stdout) parts.push(res.stdout);
    if (res.stderr) parts.push(res.stderr);
    if (res.error) parts.push(res.error);
  }
  return parts.join("\n").slice(0, 64_000);
}

/**
 * Baseline artifacts derived from the run request, used only when the model did
 * not persist the required kind. They are schema-valid and explicitly labelled
 * `provenance: "baseline"` (or `"execution unavailable"` for test-results) so
 * nobody mistakes them for model or real-runner output.
 */
export function synthesizeArtifact(run: RunMetadata, kind: string): Record<string, unknown> | null {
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
        tddVerified: false,
        total: 0,
        passed: 0,
        failed: 0,
        cases: [],
        executed: false,
        provenance: "execution unavailable",
        note: "Test execution was unavailable; no real tests were executed.",
      };
    case "security-findings":
      return buildSecurityArtifact({ runId: run.runId, runDir: "" });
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

function isAbortOrBudgetError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  const code = (err as { code?: string }).code;
  return (
    name === "BudgetExhaustedError" ||
    name === "RunCancelledError" ||
    name === "PhaseTimeoutError" ||
    name === "AbortError" ||
    code === "BUDGET_EXHAUSTED" ||
    code === "RUN_CANCELLED"
  );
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
  const missingBefore = missingKindsNow(runDir, run.runId, phase.requires);

  const isIteration = phase.id.startsWith("iteration");
  const iterationNumber = isIteration ? parseIterationNumber(phase.id) : 1;
  const runner = deps.testRunner ?? createTestRunner();
  const targetUrl = deps.targetUrl ?? process.env.BASE_URL ?? "http://127.0.0.1:3000";

  let redResult: TestExecutionResult | null = null;
  let greenResult: TestExecutionResult | null = null;
  let specPath = "";

  if (isIteration) {
    specPath = ensureSpecForIteration(deps.run(), runDir);
    deps.onStreamEvent?.({
      type: "tests.started",
      phaseId: phase.id,
      agentId: "qori",
      parentAgentId: graph.rootAgentId,
      namespace: [],
      payload: { iteration: iterationNumber, testPhase: "RED" },
    });
    redResult = await runner.run({
      runId: run.runId,
      runDir,
      specPath,
      targetUrl,
      grep: iterationNumber === 1 ? "@G3.1" : undefined,
      phase: "RED",
      signal: deps.signal,
      secrets: graph.secrets,
    });
    deps.onStreamEvent?.({
      type: "tests.completed",
      phaseId: phase.id,
      agentId: "qori",
      parentAgentId: graph.rootAgentId,
      namespace: [],
      payload: {
        iteration: iterationNumber,
        testPhase: "RED",
        executed: redResult.executed,
        total: redResult.total,
        passed: redResult.passed,
        failed: redResult.failed,
      },
    });
    if (!redResult.executed) {
      deps.onTestUnavailable?.({
        iteration: iterationNumber,
        status: redResult.status,
        reason: redResult.error ?? "Test execution unavailable",
      });
    }
  }

  let structuredResponse: PhaseOutput | undefined;
  let degraded: string | undefined;

  const phaseTimeoutMs = deps.phaseTimeoutMs ?? (Number(process.env.DEEPAGENTS_PHASE_TIMEOUT_MS) || 300_000);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(
      Object.assign(new Error(`Phase "${phase.id}" timed out after ${phaseTimeoutMs} ms`), {
        name: "PhaseTimeoutError",
      }),
    );
  }, phaseTimeoutMs);

  const combinedSignal = deps.signal
    ? AbortSignal.any([deps.signal, timeoutController.signal])
    : timeoutController.signal;

  try {
    if (deps.signal?.aborted) {
      throw Object.assign(new Error("Run cancelled"), { name: "RunCancelledError", code: "RUN_CANCELLED" });
    }
    const recursionLimit = Number(process.env.DEEPAGENTS_RECURSION_LIMIT) || 50;
    const phaseInput = { messages: [{ role: "user", content: phasePrompt(run, phase) }] };

    const abortPromise = new Promise<never>((_, reject) => {
      combinedSignal.addEventListener(
        "abort",
        () => reject(combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("Phase aborted")),
        { once: true },
      );
    });

    if (graph.stream) {
      const normalizer = new StreamChunkNormalizer({
        rootAgentId: graph.rootAgentId,
        phaseId: phase.id,
        secrets: graph.secrets,
      });

      const consumeStream = async (): Promise<PhaseOutput | undefined> => {
        const iterable = await graph.stream!(phaseInput, {
          metadata: { phase: phase.id, runId: run.runId },
          recursionLimit: deps.recursionLimit ?? recursionLimit,
          signal: combinedSignal,
          streamMode: ["updates", "messages", "custom", "values"],
          subgraphs: true,
          ...(deps.callbacks?.length ? { callbacks: deps.callbacks } : {}),
        });
        for await (const rawChunk of iterable) {
          if (combinedSignal.aborted) {
            throw combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("Phase aborted");
          }
          const normalized = normalizer.ingest(rawChunk);
          for (const ev of normalized) {
            deps.onStreamEvent?.(ev);
          }
        }
        return normalizer.structuredResponse;
      };

      structuredResponse = await Promise.race([consumeStream(), abortPromise]);
    } else {
      const result = await Promise.race([
        graph.invoke(phaseInput, {
          metadata: { phase: phase.id, runId: run.runId },
          recursionLimit: deps.recursionLimit ?? recursionLimit,
          signal: combinedSignal,
          ...(deps.callbacks?.length ? { callbacks: deps.callbacks } : {}),
        }),
        abortPromise,
      ]);
      structuredResponse = result.structuredResponse;
    }
  } catch (err) {
    if (isAbortOrBudgetError(err)) {
      throw err;
    }
    // A model failure is not fatal by itself: the gate review decides. Keep the
    // error in the trace and continue with whatever the phase already wrote.
    degraded = err instanceof Error ? err.message : String(err);
  } finally {
    clearTimeout(timer);
  }

  if (isIteration && redResult?.executed) {
    deps.onStreamEvent?.({
      type: "tests.started",
      phaseId: phase.id,
      agentId: "qori",
      parentAgentId: graph.rootAgentId,
      namespace: [],
      payload: { iteration: iterationNumber, testPhase: "GREEN" },
    });
    greenResult = await runner.run({
      runId: run.runId,
      runDir,
      specPath,
      targetUrl,
      grep: iterationNumber === 1 ? "@G3.1" : undefined,
      phase: "GREEN",
      signal: deps.signal,
      secrets: graph.secrets,
    });
    deps.onStreamEvent?.({
      type: "tests.completed",
      phaseId: phase.id,
      agentId: "qori",
      parentAgentId: graph.rootAgentId,
      namespace: [],
      payload: {
        iteration: iterationNumber,
        testPhase: "GREEN",
        executed: greenResult.executed,
        total: greenResult.total,
        passed: greenResult.passed,
        failed: greenResult.failed,
      },
    });
  }

  if (isIteration) {
    const testArtifactRel = `artifacts/test-results-${iterationNumber}.json`;
    const testArtifactTarget = path.join(runDir, testArtifactRel);
    fs.mkdirSync(path.dirname(testArtifactTarget), { recursive: true });

    if (redResult && redResult.executed && greenResult && greenResult.executed) {
      const redCases = redResult.cases.map((c) => ({
        testId: c.testId,
        criterionId: c.criterionId,
        phase: "RED" as const,
        passed: c.passed,
        durationMs: c.durationMs,
        ...(c.message ? { message: c.message } : {}),
      }));
      const greenCases = greenResult.cases.map((c) => ({
        testId: c.testId,
        criterionId: c.criterionId,
        phase: "GREEN" as const,
        passed: c.passed,
        durationMs: c.durationMs,
        ...(c.message ? { message: c.message } : {}),
      }));

      const redObserved = redCases.some((c) => !c.passed) || (!redCases.length && !redResult.ok);
      const greenObserved = greenResult.failed === 0 && (greenCases.some((c) => c.passed) || greenResult.ok);
      const tddVerified = redObserved && greenObserved;

      if (!redObserved) {
        deps.onTddCheck?.({
          iteration: iterationNumber,
          tddVerified: false,
          reason: "First execution (RED phase) already passed with 0 failures; RED-before-GREEN not observed.",
        });
      } else {
        deps.onTddCheck?.({ iteration: iterationNumber, tddVerified });
      }

      const artifact = TestResultsArtifactSchema.parse({
        kind: "test-results",
        runId: run.runId,
        iteration: iterationNumber,
        tddVerified,
        total: greenResult.total,
        passed: greenResult.passed,
        failed: greenResult.failed,
        cases: [...redCases, ...greenCases],
        provenance: "real",
        executed: true,
        runnerKind: runner.kind,
        durationMs: redResult.durationMs + greenResult.durationMs,
        output: combinedOutputText(redResult, greenResult),
        ...(!redObserved
          ? { note: "First execution was already green; RED-before-GREEN was not observed." }
          : {}),
      });
      fs.writeFileSync(testArtifactTarget, JSON.stringify(artifact, null, 2) + "\n", "utf8");
      deps.onArtifact?.(testArtifactRel);
    } else if (!fs.existsSync(testArtifactTarget) && missingKindsNow(runDir, run.runId, ["test-results"]).length > 0) {
      const reason =
        greenResult?.error ??
        redResult?.error ??
        "Test execution was unavailable; no real tests were executed.";
      const unavailableArtifact = TestResultsArtifactSchema.parse({
        kind: "test-results",
        runId: run.runId,
        iteration: iterationNumber,
        tddVerified: false,
        total: 0,
        passed: 0,
        failed: 0,
        cases: [],
        provenance: "execution unavailable",
        executed: false,
        runnerKind: runner.kind,
        note: reason,
      });
      fs.writeFileSync(testArtifactTarget, JSON.stringify(unavailableArtifact, null, 2) + "\n", "utf8");
      deps.onSynthesis?.(testArtifactRel, "test-results");
    }

    // Security review from real execution/workspace signals + any model findings.
    const currentManifest = collectArtifacts(runDir, run.runId);
    const existingSecurity = securityOf(currentManifest);
    const output = combinedOutputText(redResult, greenResult);
    if (!existingSecurity || output) {
      const secArtifact = SecurityFindingsArtifactSchema.parse(
        buildSecurityArtifact({
          runId: run.runId,
          runDir,
          testOutput: output || undefined,
          existing: existingSecurity,
        }),
      );
      const secRel = `artifacts/security-findings-${iterationNumber}.json`;
      fs.writeFileSync(path.join(runDir, secRel), JSON.stringify(secArtifact, null, 2) + "\n", "utf8");
      if (existingSecurity) deps.onArtifact?.(secRel);
      else deps.onSynthesis?.(secRel, "security-findings");
    }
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
    const validated = ArtifactSchema.parse(baseline);
    const target = path.join(runDir, relArtifactName(required));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(validated, null, 2) + "\n", "utf8");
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

