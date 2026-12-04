import { z } from "zod";

/* ------------------------------------------------------------------ */
/* Structured SDLC artifacts (Phase 2 + Phase 5)                       */
/* ------------------------------------------------------------------ */

export const StorySchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  description: z.string().min(1),
  priority: z.enum(["P0", "P1", "P2"]).default("P1"),
  acceptanceCriteriaIds: z.array(z.string()).default([]),
});

export const RequirementsArtifactSchema = z.object({
  kind: z.literal("requirements"),
  runId: z.string().min(1),
  requestTitle: z.string().min(1),
  requestType: z.enum(["new-app", "enhancement", "bugfix"]).default("new-app"),
  stories: z.array(StorySchema).min(1),
  nonFunctionalRequirements: z.array(z.string()).default([]),
});

export const AcceptanceCriterionSchema = z.object({
  id: z.string().min(1),
  storyId: z.string().min(1),
  given: z.string().min(1),
  when: z.string().min(1),
  then: z.string().min(1),
  /** The `data-testid` the generated Playwright test asserts on. */
  testId: z.string().min(1),
  /** Route the test navigates to (e.g. `/tax-invoices/new`); defaults to `/`. */
  route: z.string().startsWith("/").optional(),
  /** Role / account the test logs in as (e.g. `finance.user`); defaults to `app.user`. */
  role: z.string().min(1).optional(),
  /** Optional `data-testid` of an input the test fills before acting. */
  fillTestId: z.string().min(1).optional(),
  /** Optional value for `fillTestId`. */
  fillValue: z.string().optional(),
});

export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterionSchema>;

export const AcceptanceCriteriaArtifactSchema = z.object({
  kind: z.literal("acceptance-criteria"),
  runId: z.string().min(1),
  criteria: z.array(AcceptanceCriterionSchema).min(1),
});

export const ArchitectureDecisionSchema = z.object({
  kind: z.literal("architecture"),
  runId: z.string().min(1),
  summary: z.string().min(1),
  decisions: z
    .array(
      z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        context: z.string().min(1),
        decision: z.string().min(1),
        consequences: z.array(z.string()).default([]),
      }),
    )
    .min(1),
  components: z.array(z.string()).default([]),
});

export const TestCaseResultSchema = z.object({
  testId: z.string().min(1),
  criterionId: z.string().min(1),
  phase: z.enum(["RED", "GREEN"]),
  passed: z.boolean(),
  durationMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
});

export const TestResultsArtifactSchema = z.object({
  kind: z.literal("test-results"),
  runId: z.string().min(1),
  iteration: z.number().int().min(1).default(1),
  tddVerified: z.boolean(),
  total: z.number().int().min(0),
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  cases: z.array(TestCaseResultSchema).default([]),
  provenance: z.string().optional(),
  executed: z.boolean().optional(),
  runnerKind: z.enum(["local", "docker"]).optional(),
  durationMs: z.number().nonnegative().optional(),
  note: z.string().optional(),
  output: z.string().optional(),
});

export const SecurityFindingSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  title: z.string().min(1),
  description: z.string().min(1),
  mitigation: z.string().min(1),
  resolved: z.boolean().default(false),
  origin: z.enum(["signal", "model", "baseline"]).optional(),
});

export const SecurityFindingsArtifactSchema = z
  .object({
    kind: z.literal("security-findings"),
    runId: z.string().min(1),
    approved: z.boolean(),
    findings: z.array(SecurityFindingSchema).default([]),
    provenance: z.string().optional(),
    origin: z.enum(["signals", "model", "baseline"]).optional(),
    note: z.string().optional(),
  })
  .superRefine((artifact, ctx) => {
    const blocking = artifact.findings.filter(
      (f) => (f.severity === "critical" || f.severity === "high") && !f.resolved,
    );
    if (artifact.approved && blocking.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["approved"],
        message: `Cannot approve security-findings with ${blocking.length} unresolved critical/high finding(s): ${blocking.map((b) => b.id).join(", ")}`,
      });
    }
  });

export const PhaseOutputSchema = z.object({
  kind: z.literal("phase-output"),
  runId: z.string().min(1),
  phase: z.string().min(1),
  gatePassed: z.boolean(),
  summary: z.string().min(1),
  artifactPaths: z.array(z.string()).default([]),
  nextPhase: z.string().nullable().default(null),
});

export const ArtifactSchema = z.discriminatedUnion("kind", [
  RequirementsArtifactSchema,
  AcceptanceCriteriaArtifactSchema,
  ArchitectureDecisionSchema,
  TestResultsArtifactSchema,
  SecurityFindingsArtifactSchema,
  PhaseOutputSchema,
]);

export type Artifact = z.infer<typeof ArtifactSchema>;
export type PhaseOutput = z.infer<typeof PhaseOutputSchema>;
export type RequirementsArtifact = z.infer<typeof RequirementsArtifactSchema>;
export type AcceptanceCriteriaArtifact = z.infer<typeof AcceptanceCriteriaArtifactSchema>;
export type ArchitectureArtifact = z.infer<typeof ArchitectureDecisionSchema>;
export type TestResultsArtifact = z.infer<typeof TestResultsArtifactSchema>;
export type SecurityFindingsArtifact = z.infer<typeof SecurityFindingsArtifactSchema>;

/** The six artifact kinds every delivery run is expected to persist. */
export const CORE_ARTIFACT_KINDS = [
  "requirements",
  "acceptance-criteria",
  "architecture",
  "test-results",
  "security-findings",
  "phase-output",
] as const;

export type CoreArtifactKind = (typeof CORE_ARTIFACT_KINDS)[number];

export const ArtifactKindSchema = z.enum(CORE_ARTIFACT_KINDS);

/* ------------------------------------------------------------------ */
/* Phase 4: SDLC gates / human-in-the-loop                             */
/* ------------------------------------------------------------------ */

/**
 * Explicit gate lifecycle. A gate only pauses a run while it is
 * `awaiting_approval`; both `approved` and `rejected` are terminal outcomes for
 * that gate attempt. `rejected` re-opens a *new* attempt of the same gate once an
 * operator asks the run to rework, so the history is always append-only.
 */
export const GateStatusSchema = z.enum(["pending", "awaiting_approval", "approved", "rejected"]);
export type GateStatus = z.infer<typeof GateStatusSchema>;

export const GateDecisionTypeSchema = z.enum(["approve", "reject"]);
export type GateDecisionType = z.infer<typeof GateDecisionTypeSchema>;

export const GateDecisionSchema = z.object({
  decision: GateDecisionTypeSchema,
  /** Who signed the gate. API/CLI default to "operator"; `--auto-approve` uses "auto-approve". */
  reviewer: z.string().min(1).default("operator"),
  note: z.string().default(""),
  at: z.string().min(1),
});
export type GateDecision = z.infer<typeof GateDecisionSchema>;

export const GateStateSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  phaseId: z.string().min(1),
  /** 1-based attempt, incremented when a rejection sends the phase back to rework. */
  attempt: z.number().int().min(1).default(1),
  status: GateStatusSchema.default("pending"),
  criteria: z.array(z.string()).default([]),
  /** Artefacts that must exist in `artifacts/` before the gate may be approved. */
  requires: z.array(z.string()).default([]),
  openedAt: z.string().nullable().default(null),
  decidedAt: z.string().nullable().default(null),
  /**
   * Attempt number that already carries a decision. LangGraph replays the gate
   * node when a run resumes, so this is what keeps a replay from re-opening an
   * already-reviewed attempt.
   */
  reviewedAttempt: z.number().int().min(0).nullable().default(null),
  decision: GateDecisionSchema.nullable().default(null),
  /** Every decision ever taken for this gate (all attempts), newest last. */
  history: z.array(GateDecisionSchema).default([]),
});
export type GateState = z.infer<typeof GateStateSchema>;

export const RunStatusSchema = z.enum([
  "pending",
  "running",
  "awaiting_approval",
  "rejected",
  "completed",
  "failed",
  "dry-run",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const PhaseStateSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  gateId: z.string().nullable().default(null),
  status: z.enum(["pending", "running", "awaiting_approval", "approved", "rejected", "completed", "skipped"]).default("pending"),
  startedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
  summary: z.string().optional(),
  artifacts: z.array(z.string()).default([]),
});
export type PhaseState = z.infer<typeof PhaseStateSchema>;

/** One phase-level checkpoint record, mirrored to `trace.jsonl`. */
export const RunCheckpointSchema = z.object({
  at: z.string().min(1),
  step: z.number().int().min(0),
  phaseId: z.string().min(1),
  status: z.string().min(1),
  gateId: z.string().nullable().default(null),
});
export type RunCheckpoint = z.infer<typeof RunCheckpointSchema>;

/* ------------------------------------------------------------------ */
/* Phase 6 + Phase 7: test execution, budgets, usage & cancellation    */
/* ------------------------------------------------------------------ */

export const RunBudgetSchema = z.object({
  maxModelCalls: z.number().int().min(1).default(100),
  maxToolCalls: z.number().int().min(1).default(200),
  maxWallClockMs: z.number().int().min(100).default(900_000),
  maxTokens: z.number().int().min(1).default(1_000_000),
  maxCostUsd: z.number().nonnegative().default(10),
});
export type RunBudget = z.infer<typeof RunBudgetSchema>;

export const RunUsageSchema = z.object({
  modelCalls: z.number().int().nonnegative().default(0),
  toolCalls: z.number().int().nonnegative().default(0),
  promptTokens: z.number().int().nonnegative().default(0),
  completionTokens: z.number().int().nonnegative().default(0),
  tokens: z.number().int().nonnegative().default(0),
  estimatedCostUsd: z.number().nonnegative().default(0),
  elapsedMs: z.number().nonnegative().default(0),
});
export type RunUsage = z.infer<typeof RunUsageSchema>;

export const TestRunCaseSchema = z.object({
  testId: z.string().min(1),
  criterionId: z.string().min(1),
  title: z.string().default(""),
  phase: z.enum(["RED", "GREEN"]).default("GREEN"),
  passed: z.boolean(),
  durationMs: z.number().nonnegative().default(0),
  message: z.string().optional(),
});
export type TestRunCase = z.infer<typeof TestRunCaseSchema>;

export const TestRunRecordSchema = z.object({
  testRunId: z.string().min(1),
  runId: z.string().min(1),
  kind: z.enum(["local", "docker"]),
  status: z.enum(["running", "passed", "failed", "unavailable", "timed_out", "cancelled", "error"]),
  executed: z.boolean().default(false),
  targetUrl: z.string().min(1),
  specPath: z.string().min(1),
  grep: z.string().optional(),
  phase: z.enum(["RED", "GREEN"]).optional(),
  startedAt: z.string().min(1),
  finishedAt: z.string().nullable().default(null),
  durationMs: z.number().nonnegative().default(0),
  total: z.number().int().min(0).default(0),
  passed: z.number().int().min(0).default(0),
  failed: z.number().int().min(0).default(0),
  cases: z.array(TestRunCaseSchema).default([]),
  stdout: z.string().default(""),
  stderr: z.string().default(""),
  error: z.string().optional(),
  triggeredBy: z.string().default("operator"),
});
export type TestRunRecord = z.infer<typeof TestRunRecordSchema>;

export const RunMetadataSchema = z.object({
  runId: z.string().min(1),
  title: z.string().min(1),
  requestType: z.enum(["new-app", "enhancement", "bugfix"]).default("new-app"),
  iterations: z.number().int().min(1).default(1),
  status: RunStatusSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  agentsInvolved: z.array(z.string()).default([]),
  artifacts: z.array(z.string()).default([]),
  summary: z.string().optional(),
  error: z.string().optional(),
  /** Gate register for this run (G1, G2, G3.n … G4). */
  gates: z.array(GateStateSchema).default([]),
  /** Ordered phase plan with per-phase status. */
  phases: z.array(PhaseStateSchema).default([]),
  /** Index into `phases` of the phase currently executing (or waiting). */
  stepIndex: z.number().int().min(0).default(0),
  /** Gate the run is blocked on, or null. */
  currentGateId: z.string().nullable().default(null),
  /** True when gates were auto-approved (headless `--auto-approve`). */
  autoApprove: z.boolean().default(false),
  /** How many times one gate may be rejected before the run fails. */
  maxGateAttempts: z.number().int().min(1).default(3),
  checkpoints: z.array(RunCheckpointSchema).default([]),
  budget: RunBudgetSchema.optional(),
  usage: RunUsageSchema.optional(),
  cancelledAt: z.string().nullable().optional(),
  cancelledBy: z.string().nullable().optional(),
});

export type RunMetadata = z.infer<typeof RunMetadataSchema>;

/* ------------------------------------------------------------------ */
/* API payloads                                                        */
/* ------------------------------------------------------------------ */

export const GateDecisionRequestSchema = z
  .object({
    gateId: z.string().min(1).optional(),
    decision: GateDecisionTypeSchema,
    note: z.string().max(4000).optional(),
    reviewer: z.string().min(1).max(120).optional(),
    async: z.boolean().optional(),
  })
  .strict();
export type GateDecisionRequest = z.infer<typeof GateDecisionRequestSchema>;

export const StartRunRequestSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    requestType: z.enum(["new-app", "enhancement", "bugfix"]).optional(),
    iterations: z.number().int().min(1).max(10).optional(),
    autoApprove: z.boolean().optional(),
    dryRun: z.boolean().optional(),
    async: z.boolean().optional(),
    targetUrl: z.string().url().optional(),
    budget: RunBudgetSchema.partial().optional(),
  })
  .strict();
export type StartRunRequest = z.infer<typeof StartRunRequestSchema>;

export const StartTestRunRequestSchema = z
  .object({
    targetUrl: z.string().url().optional(),
    specPath: z.string().min(1).max(300).optional(),
    grep: z.string().max(200).optional(),
    phase: z.enum(["RED", "GREEN"]).optional(),
  })
  .strict();
export type StartTestRunRequest = z.infer<typeof StartTestRunRequestSchema>;

export const CancelRunRequestSchema = z
  .object({
    reason: z.string().max(1000).optional(),
  })
  .strict();
export type CancelRunRequest = z.infer<typeof CancelRunRequestSchema>;
