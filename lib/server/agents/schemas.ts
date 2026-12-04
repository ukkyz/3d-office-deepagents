import { z } from "zod";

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
  testId: z.string().min(1),
});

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
});

export const SecurityFindingSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["critical", "high", "medium", "low", "info"]),
  title: z.string().min(1),
  description: z.string().min(1),
  mitigation: z.string().min(1),
  resolved: z.boolean().default(false),
});

export const SecurityFindingsArtifactSchema = z.object({
  kind: z.literal("security-findings"),
  runId: z.string().min(1),
  approved: z.boolean(),
  findings: z.array(SecurityFindingSchema).default([]),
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

export const RunStatusSchema = z.enum(["pending", "running", "completed", "failed", "dry-run"]);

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
});

export type RunMetadata = z.infer<typeof RunMetadataSchema>;
