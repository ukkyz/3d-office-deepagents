// Phase 5: playbook & bundle generator.
//
// Transforms a run's *persisted* artifacts into operator deliverables:
//   - PLAYBOOK.md          markdown delivery playbook (charter, org, gates,
//                          requirements, architecture, tests, security, release)
//   - <run>.feature        one Gherkin feature per story / criterion
//   - <run>.spec.js        Playwright spec generated from the acceptance criteria
//   - playwright.config.js same config the scripted office ships
//   - *.zip                store-only ZIP of all of the above
//
// The renderers mirror lib/office/sim/playbook.js (same table style, tags,
// data-testid contract and ZIP format) but read real files instead of the
// scripted engine state, and reuse its `makeZip` / `buildConfig` verbatim.
import fs from "node:fs";
import path from "node:path";
import { buildConfig, makeZip } from "../../office/sim/playbook.js";
import { AGENT_BY_ID, AGENTS } from "../org";
import {
  acceptanceOf,
  architectureOf,
  collectArtifacts,
  phaseOutputOf,
  requirementsOf,
  securityOf,
  testResultsOf,
  type ArtifactManifest,
} from "./artifacts";
import type {
  AcceptanceCriteriaArtifact,
  AcceptanceCriterion,
  ArchitectureArtifact,
  GateState,
  RequirementsArtifact,
  RunMetadata,
  SecurityFindingsArtifact,
  TestResultsArtifact,
} from "./schemas";

export type PlaybookInput = {
  run: RunMetadata;
  /** Run directory; artifacts are read from `<runDir>/artifacts`. */
  runDir: string;
  /** Override the manifest (tests, API) to avoid re-reading disk. */
  manifest?: ArtifactManifest;
};

export type PlaybookFiles = {
  runId: string;
  slug: string;
  generatedAt: string;
  playbook: string;
  feature: string;
  spec: string;
  config: string;
  manifestJson: string;
  /** ZIP-relative → ZIP-absolute file map, ready for makeZip(). */
  files: { name: string; data: string }[];
  /** The same ZIP as bytes. */
  zip: Uint8Array;
  /** ZIP file name, e.g. `2026-12-04-my-run-delivery-bundle.zip`. */
  zipName: string;
  manifest: ArtifactManifest;
  warnings: string[];
};

/* ------------------------------------------------------------------ */
/* Formatting helpers (same conventions as lib/office/sim/playbook.js) */
/* ------------------------------------------------------------------ */

const q = (s: unknown) => String(s ?? "").replace(/\|/g, "\\|");
const table = (head: string[], rows: unknown[][]): string =>
  [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`, ...rows.map((r) => `| ${r.map(q).join(" | ")} |`)].join("\n");
const box = (b: boolean) => (b ? "[x]" : "[ ]");
const J = (v: unknown) => JSON.stringify(v);
const STATE_LABEL: Record<string, string> = {
  pending: "PENDING",
  awaiting_approval: "IN REVIEW",
  approved: "PASSED",
  rejected: "REJECTED",
};

export function runSlug(run: RunMetadata): string {
  return run.runId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "run";
}

function agentName(id: string | null | undefined): string {
  if (!id) return "—";
  return AGENT_BY_ID[id]?.name ?? id;
}

const CORE_KIND_ORDER = [
  "requirements",
  "acceptance-criteria",
  "architecture",
  "test-results",
  "security-findings",
  "phase-output",
] as const;

function presentKinds(manifest: ArtifactManifest): Set<string> {
  return new Set(manifest.kinds.filter((k) => k.present).map((k) => k.kind));
}

/* ------------------------------------------------------------------ */
/* PLAYBOOK.md                                                         */
/* ------------------------------------------------------------------ */

export function buildPlaybookMarkdown({ run, manifest }: { run: RunMetadata; manifest: ArtifactManifest }): string {
  const o: string[] = [];
  const kinds = presentKinds(manifest);
  const requirements = requirementsOf(manifest);
  const acceptance = acceptanceOf(manifest);
  const architecture = architectureOf(manifest);
  const tests = testResultsOf(manifest);
  const security = securityOf(manifest);
  const phaseOutput = phaseOutputOf(manifest);
  const started = run.phases.filter((p) => p.status !== "pending");

  o.push(`# Delivery Playbook — ${run.title}`);
  o.push(
    `> **${run.runId}** · ${run.requestType} · ${run.iterations} iteration(s) · status **${run.status}** · ` +
      `playbook generated ${new Date().toISOString()} from \`runs/${run.runId}/artifacts/\``,
  );

  /* 1. Charter */
  o.push("## 1. Charter");
  o.push(
    [
      `- **Request:** ${run.title}`,
      `- **Classification:** ${run.requestType} · delivery model: hierarchical multi-agent harness · TDD (RED → GREEN → REFACTOR) · ${run.iterations} iteration(s)`,
      `- **Gates:** ${run.gates.map((g) => g.id).join(", ") || "none configured"}`,
      `- **Definition of Done:** every acceptance criterion automated in Playwright and green · security gate approved · go/no-go approved · playbook archived`,
      run.autoApprove ? "- **Approval mode:** gates were auto-approved (headless run) — see the gate register for the reviewer." : "- **Approval mode:** human-in-the-loop — every gate was signed by an operator.",
    ].join("\n"),
  );

  /* 2. Organization */
  o.push("## 2. Organization");
  o.push(
    table(
      ["Tier", "Agent", "Role", "Reports to"],
      AGENTS.map((a) => [a.tier, a.name, a.role, a.boss ? agentName(a.boss) : "—"]),
    ),
  );

  /* 3. Gate register */
  o.push("## 3. Gate Register");
  if (run.gates.length) {
    o.push(
      table(
        ["Gate", "Name", "Phase", "Review", "Result", "Reviewer", "Decided", "Note"],
        run.gates.map((g) => [
          g.id,
          g.name,
          g.phaseId,
          g.attempt,
          STATE_LABEL[g.status] ?? g.status.toUpperCase(),
          g.decision?.reviewer ?? "—",
          g.decidedAt ?? "—",
          g.decision?.note ?? "",
        ]),
      ),
    );
    for (const gate of run.gates) {
      o.push(gateCriteriaLine(gate, manifest));
    }
  } else {
    o.push("_No gates configured for this run._");
  }

  /* 4. Phase log */
  if (started.length) {
    o.push("## 4. Phase Log");
    o.push(
      table(
        ["#", "Phase", "Status", "Gate", "Started", "Finished", "Summary"],
        run.phases.map((p, i) => [
          i + 1,
          p.label,
          p.status.toUpperCase(),
          p.gateId ?? "—",
          p.startedAt ?? "—",
          p.finishedAt ?? "—",
          p.summary ?? "",
        ]),
      ),
    );
  }

  /* 5. Requirements baseline */
  if (kinds.has("requirements") && requirements) {
    o.push("## 5. Requirements Baseline");
    o.push(table(["Story", "Title", "Priority", "Criteria"], requirements.stories.map((s) => [s.id, s.title, s.priority, s.acceptanceCriteriaIds.join(", ") || "—"])));
    o.push(
      requirements.stories
        .map((s) => `**${s.id} — ${s.title}**\n\n${s.description}`)
        .join("\n\n"),
    );
    if (requirements.nonFunctionalRequirements.length) {
      o.push("**Non-functional requirements**");
      o.push(requirements.nonFunctionalRequirements.map((n) => `- ${n}`).join("\n"));
    }
  }

  /* 6. Acceptance criteria */
  if (kinds.has("acceptance-criteria") && acceptance) {
    o.push("## 6. Acceptance Criteria");
    o.push(
      table(
        ["AC", "Story", "Test id", "Given", "When", "Then"],
        acceptance.criteria.map((c) => [c.id, c.storyId, c.testId, c.given, c.when, c.then]),
      ),
    );
  }

  /* 7. Architecture */
  if (kinds.has("architecture") && architecture) {
    o.push("## 7. Architecture & Design");
    o.push(architecture.summary);
    if (architecture.components.length) {
      o.push("**Components**");
      o.push(architecture.components.map((c) => `- ${c}`).join("\n"));
    }
    o.push("**Architecture decisions**");
    o.push(table(["ADR", "Title", "Decision", "Consequences"], architecture.decisions.map((d) => [d.id, d.title, d.decision, d.consequences.join("; ") || "—"])));
  }

  /* 8. Test traceability */
  if (kinds.has("test-results") && tests) {
    o.push("## 8. Test Traceability");
    o.push(
      table(
        ["Metric", "Value"],
        [
          ["Iteration", tests.iteration],
          ["TDD verified (RED before GREEN)", tests.tddVerified ? "yes" : "no"],
          ["Total", tests.total],
          ["Passed", tests.passed],
          ["Failed", tests.failed],
        ],
      ),
    );
    if (tests.cases.length) {
      o.push(
        table(
          ["Test", "AC", "Phase", "Result", "Message"],
          tests.cases.map((c) => [c.testId, c.criterionId, c.phase, c.passed ? "PASS" : "FAIL", c.message ?? ""]),
        ),
      );
    }
  }

  /* 9. Security findings */
  if (kinds.has("security-findings") && security) {
    o.push("## 9. Security Review");
    o.push(`Gate result: **${security.approved ? "APPROVED" : "BLOCKED"}**`);
    if (security.findings.length) {
      o.push(
        table(
          ["ID", "Severity", "Finding", "Mitigation", "Resolved"],
          security.findings.map((f) => [f.id, f.severity, f.title, f.mitigation, f.resolved ? "yes" : "no"]),
        ),
      );
    } else {
      o.push("_No findings were raised._");
    }
  }

  /* 10. Release */
  if (kinds.has("phase-output") && phaseOutput) {
    o.push("## 10. Release Readiness");
    o.push(
      [
        `- ${box(phaseOutput.gatePassed)} Phase gate passed`,
        `- ${box(phaseOutput.nextPhase === null)} Delivery closed (next phase: ${phaseOutput.nextPhase ?? "none"})`,
        `- Summary: ${phaseOutput.summary}`,
      ].join("\n"),
    );
  }

  /* 11. Artifact register */
  o.push("## 11. Artifact Register");
  o.push(
    table(
      ["Kind", "Status", "File(s)"],
      CORE_KIND_ORDER.map((kind) => {
        const entry = manifest.kinds.find((k) => k.kind === kind);
        const present = entry?.present ?? false;
        return [kind, present ? "ok" : "missing", entry?.files.join(", ") || "—"];
      }),
    ),
  );
  if (manifest.invalid.length) {
    o.push("**Invalid artifact files**");
    o.push(manifest.invalid.map((f) => `- \`${f.file}\`: ${f.error}`).join("\n"));
  }

  /* 12. Traceability to the source files */
  o.push("## 12. Provenance");
  o.push(
    `Artifacts are the files the agents wrote with \`write_run_artifact\` under \`runs/${run.runId}/artifacts/\`. ` +
      "Baseline artifacts (if any) are labelled `provenance: \"baseline\"` inside the JSON.",
  );

  o.push("## 13. Change Log");
  o.push(
    table(
      ["At", "Event", "Detail"],
      run.checkpoints.slice(-40).map((c) => [c.at, c.status, `${c.phaseId}${c.gateId ? ` · ${c.gateId}` : ""}`]),
    ),
  );

  return o.join("\n\n") + "\n";
}

function gateCriteriaLine(gate: GateState, manifest: ArtifactManifest): string {
  const kinds = presentKinds(manifest);
  const required = gate.requires.map((kind) => `${box(kinds.has(kind))} ${kind}`);
  const criteria = gate.criteria.map((c) => `${box(gate.status === "approved")} ${c}`);
  return `**${gate.id} — ${gate.name}** · ${[...required, ...criteria].join(" · ")}`;
}

/* ------------------------------------------------------------------ */
/* Gherkin feature                                                     */
/* ------------------------------------------------------------------ */

function gherkinEscape(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

/** Gate tags every criterion belongs to, matching the spec's tags. */
function gateTagsFor(run: RunMetadata): string[] {
  return ["G1", ...run.gates.filter((g) => g.id.startsWith("G3.")).map((g) => g.id).slice(0, 1)];
}

export function buildFeatureFile(run: RunMetadata, requirements: RequirementsArtifact | null, acceptance: AcceptanceCriteriaArtifact | null): string {
  const L: string[] = [`# Generated by Enterprise Agent Office · run ${run.runId}`, `# Request: ${gherkinEscape(run.title)}`, ""];
  if (!requirements || !acceptance) {
    L.push("# No requirements/acceptance-criteria artifacts were persisted for this run.");
    return L.join("\n") + "\n";
  }
  const byStory = new Map<string, AcceptanceCriterion[]>();
  for (const criterion of acceptance.criteria) {
    byStory.set(criterion.storyId, [...(byStory.get(criterion.storyId) ?? []), criterion]);
  }
  const gateTags = gateTagsFor(run);
  for (const story of requirements.stories) {
    const criteria = byStory.get(story.id) ?? [];
    if (!criteria.length) continue;
    L.push(
      `@${run.requestType.replace(/[^a-z0-9-]/gi, "-")} @${story.id} @${story.priority} ${gateTags.map((g) => `@${g}`).join(" ")}`,
      `Feature: ${story.id} ${gherkinEscape(story.title)}`,
      `  ${gherkinEscape(story.description)}`,
      "",
    );
    for (const criterion of criteria) {
      L.push(
        `  @${criterion.id} @${criterion.testId}`,
        `  Scenario: ${gherkinEscape(criterion.id)} ${gherkinEscape(criterion.then)}`,
        `    Given ${gherkinEscape(criterion.given)}`,
        `    When ${gherkinEscape(criterion.when)}`,
        `    Then ${gherkinEscape(criterion.then)}`,
        "",
      );
    }
  }
  return L.join("\n");
}

/* ------------------------------------------------------------------ */
/* Playwright spec                                                     */
/* ------------------------------------------------------------------ */

const LOGIN_HELPER = [
  "/** Logs in through the shared data-testid contract (login-user / login-password / login-submit). */",
  "async function login(page, user) {",
  "  await page.goto('/login');",
  "  await page.getByTestId('login-user').fill(user);",
  "  await page.getByTestId('login-password').fill(process.env.E2E_PASSWORD ?? 'changeme');",
  "  await page.getByTestId('login-submit').click();",
  "  await expect(page.getByTestId('app-shell')).toBeVisible();",
  "}",
];

/**
 * Turns an acceptance criterion into a Playwright test body. The data-testid
 * contract is the same one the scripted office uses (login-user/login-password/
 * login-submit, field-*, action-*, status/error), so the generated suite runs
 * against any app that honours it.
 */
function testBody(criterion: AcceptanceCriterion): string[] {
  const lines: string[] = [];
  lines.push(`    // Given ${gherkinEscape(criterion.given)}`);
  lines.push(`    await login(page, ${J(criterion.role ?? "app.user")});`);
  lines.push(`    await page.goto(${J(criterion.route ?? "/")});`);
  if (criterion.fillTestId) {
    lines.push(`    await page.getByTestId(${J(criterion.fillTestId)}).fill(${J(criterion.fillValue ?? "")});`);
  }
  lines.push(`    // When ${gherkinEscape(criterion.when)}`);
  lines.push(`    // Then ${gherkinEscape(criterion.then)}`);
  lines.push(`    await expect(page.getByTestId(${J(criterion.testId)})).toBeVisible();`);
  return lines;
}

export function buildSpecFile(run: RunMetadata, requirements: RequirementsArtifact | null, acceptance: AcceptanceCriteriaArtifact | null): string {
  const L: string[] = [
    "// @ts-check",
    `// Generated by Enterprise Agent Office · run ${run.runId} · ${run.title.replace(/\r?\n/g, " ")}`,
    "// TDD contract: authored BEFORE implementation, so the first run MUST be RED.",
    "// Run one gate at a time:  npx playwright test --grep @G1   (or @iteration-1 …)",
    "import { test, expect } from '@playwright/test';",
    "",
    ...LOGIN_HELPER,
    "",
  ];
  if (!requirements || !acceptance) {
    L.push("test.describe('delivery', () => {", "  test.skip('no acceptance criteria were persisted for this run', () => {});", "});", "");
    return L.join("\n");
  }
  // Stories are baselined at G1 (Requirements Review); the first iteration gate
  // runs the first automated suite, so every criterion is tagged with both.
  const gateTags = gateTagsFor(run);
  for (const story of requirements.stories) {
    const criteria = acceptance.criteria.filter((c) => c.storyId === story.id);
    if (!criteria.length) continue;
    L.push(`test.describe(${J(`${story.id} ${story.title}`)}, () => {`);
    for (const criterion of criteria) {
      const tags = [J(`@${story.id}`), J(`@${criterion.id}`), ...gateTags.map((g) => J(`@${g}`))];
      L.push(`  test(${J(`${criterion.testId} ${criterion.id} ${gherkinEscape(criterion.then)}`)}, { tag: [${tags.join(", ")}] }, async ({ page }) => {`);
      L.push(...testBody(criterion));
      L.push("  });");
    }
    L.push("});", "");
  }
  return L.join("\n");
}

/* ------------------------------------------------------------------ */
/* Bundle                                                              */
/* ------------------------------------------------------------------ */

export function bundleFiles(files: Omit<PlaybookFiles, "zip" | "zipName" | "files" | "manifest" | "warnings">): { name: string; data: string }[] {
  const dir = files.slug;
  return [
    { name: `${dir}/PLAYBOOK.md`, data: files.playbook },
    { name: `${dir}/${dir}.feature`, data: files.feature },
    { name: `${dir}/${dir}.spec.js`, data: files.spec },
    { name: `${dir}/playwright.config.js`, data: files.config },
    { name: `${dir}/artifact-manifest.json`, data: files.manifestJson },
  ];
}

/**
 * Reads the persisted run artifacts and renders every deliverable. Pure: no
 * model calls, no network. Throws only for unreadable run metadata.
 */
export function buildPlaybook(input: PlaybookInput): PlaybookFiles {
  const { run, runDir } = input;
  const manifest = input.manifest ?? collectArtifacts(runDir, run.runId);
  const requirements = requirementsOf(manifest);
  const acceptance = acceptanceOf(manifest);
  const slug = runSlug(run);

  const playbook = buildPlaybookMarkdown({ run, manifest });
  const feature = buildFeatureFile(run, requirements, acceptance);
  const spec = buildSpecFile(run, requirements, acceptance);
  const config = buildConfig() as string;
  const manifestJson = JSON.stringify(
    {
      runId: run.runId,
      title: run.title,
      status: run.status,
      generatedAt: new Date().toISOString(),
      complete: manifest.complete,
      missing: manifest.missing,
      invalid: manifest.invalid,
      kinds: manifest.kinds.map((k) => ({ kind: k.kind, present: k.present, files: k.files })),
      gates: run.gates.map((g) => ({ id: g.id, status: g.status, attempt: g.attempt, reviewer: g.decision?.reviewer ?? null })),
    },
    null,
    2,
  );

  const warnings: string[] = [];
  if (!manifest.complete) warnings.push(`Missing artifact kinds: ${manifest.missing.join(", ")}`);
  if (manifest.invalid.length) warnings.push(`Invalid artifact files: ${manifest.invalid.map((f) => f.file).join(", ")}`);

  const partial = { runId: run.runId, slug, generatedAt: new Date().toISOString(), playbook, feature, spec, config, manifestJson };
  const files = bundleFiles(partial);
  const zip = makeZip(files) as Uint8Array;
  return { ...partial, files, zip, zipName: `${slug}-delivery-bundle.zip`, manifest, warnings };
}

/** Writes the playbook + bundle next to the artifacts, so they survive a restart. */
export function persistPlaybook(runDir: string, playbook: PlaybookFiles): { playbook: string; feature: string; spec: string; zip: string } {
  const outDir = path.join(runDir, "playbook");
  fs.mkdirSync(outDir, { recursive: true });
  const playbookPath = path.join(outDir, "PLAYBOOK.md");
  const featurePath = path.join(outDir, `${playbook.slug}.feature`);
  const specPath = path.join(outDir, `${playbook.slug}.spec.js`);
  const zipPath = path.join(outDir, playbook.zipName);
  fs.writeFileSync(playbookPath, playbook.playbook, "utf8");
  fs.writeFileSync(featurePath, playbook.feature, "utf8");
  fs.writeFileSync(specPath, playbook.spec, "utf8");
  fs.writeFileSync(zipPath, Buffer.from(playbook.zip));
  return { playbook: playbookPath, feature: featurePath, spec: specPath, zip: zipPath };
}

/** Descriptive status line used by the CLI and the API listing. */
export function gateLine(run: RunMetadata): string {
  return run.gates.map((g) => `${g.id} ${g.status}`).join(" · ");
}

