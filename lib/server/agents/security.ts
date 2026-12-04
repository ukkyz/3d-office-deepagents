// Phase 6.4: security review derived from real execution signals and
// workspace artifacts, plus gate-blocking helpers for G3.n and G4.
import fs from "node:fs";
import path from "node:path";
import { securityOf, testResultsOf, type ArtifactManifest } from "./artifacts";
import type { SecurityFindingsArtifact } from "./schemas";

export type SecurityFinding = SecurityFindingsArtifact["findings"][number];

const SECRET_SIGNAL_PATTERNS: { id: string; severity: SecurityFinding["severity"]; title: string; regex: RegExp; mitigation: string }[] = [
  {
    id: "SIG-SECRET-KEY",
    severity: "critical",
    title: "Potential credential or private key material observed in output/workspace",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
    mitigation: "Remove hardcoded secrets and redact credentials before persisting or returning output.",
  },
  {
    id: "SIG-EVAL-INJECTION",
    severity: "high",
    title: "Dynamic code execution (eval / new Function) detected in workspace artifact",
    regex: /\b(?:eval|Function)\s*\(/,
    mitigation: "Replace dynamic code evaluation with static, typed functions or validated parsers.",
  },
];

const OUTPUT_SIGNAL_PATTERNS: { id: string; severity: SecurityFinding["severity"]; title: string; regex: RegExp; mitigation: string }[] = [
  {
    id: "SIG-STACKTRACE",
    severity: "medium",
    title: "Unhandled runtime exception or stack trace observed in test execution output",
    regex: /(?:TypeError|ReferenceError|SyntaxError):\s+[^\n]+|\bat\s+\S+\s+\([^)]+:\d+:\d+\)/,
    mitigation: "Handle errors cleanly and suppress stack traces in external responses.",
  },
  {
    id: "SIG-INSECURE-HTTP",
    severity: "low",
    title: "Non-loopback plaintext HTTP URL observed",
    regex: /http:\/\/(?!(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?:[:/]|$))[a-zA-Z0-9.-]+/,
    mitigation: "Use HTTPS for non-local endpoints.",
  },
];

function collectWorkspaceText(runDir: string): { file: string; text: string }[] {
  const results: { file: string; text: string }[] = [];
  const scanDirs = ["src", "playbook"];
  for (const sub of scanDirs) {
    const root = path.join(runDir, sub);
    if (!fs.existsSync(root)) continue;
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|feature)$/i.test(entry.name)) {
          try {
            const stat = fs.statSync(full);
            if (stat.size <= 256 * 1024) {
              results.push({
                file: path.relative(runDir, full).replace(/\\/g, "/"),
                text: fs.readFileSync(full, "utf8"),
              });
            }
          } catch {
            // ignore unreadable file
          }
        }
      }
    };
    walk(root);
  }
  return results;
}

export function scanSecuritySignals(input: {
  runDir: string;
  testOutput?: string;
}): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  const seen = new Set<string>();

  const output = input.testOutput ?? "";
  if (output) {
    for (const rule of [...SECRET_SIGNAL_PATTERNS, ...OUTPUT_SIGNAL_PATTERNS]) {
      if (rule.regex.test(output) && !seen.has(rule.id)) {
        seen.add(rule.id);
        findings.push({
          id: rule.id,
          severity: rule.severity,
          title: rule.title,
          description: `Observed in captured test execution output.`,
          mitigation: rule.mitigation,
          resolved: false,
          origin: "signal",
        });
      }
    }
  }

  for (const { file, text } of collectWorkspaceText(input.runDir)) {
    for (const rule of SECRET_SIGNAL_PATTERNS) {
      if (rule.regex.test(text) && !seen.has(`${rule.id}:${file}`)) {
        seen.add(`${rule.id}:${file}`);
        findings.push({
          id: `${rule.id}-${findings.length + 1}`,
          severity: rule.severity,
          title: rule.title,
          description: `Observed in workspace file ${file}.`,
          mitigation: rule.mitigation,
          resolved: false,
          origin: "signal",
        });
      }
    }
  }

  return findings;
}

export function hasBlockingSecurityFinding(findings: readonly SecurityFinding[]): boolean {
  return findings.some((f) => (f.severity === "critical" || f.severity === "high") && !f.resolved);
}

/**
 * Derives a validated `security-findings` artifact from real execution/workspace
 * signals when present, optionally merging model-authored findings.
 */
export function buildSecurityArtifact(input: {
  runId: string;
  runDir: string;
  testOutput?: string;
  existing?: SecurityFindingsArtifact | null;
}): SecurityFindingsArtifact {
  const signalFindings = scanSecuritySignals({
    runDir: input.runDir,
    testOutput: input.testOutput,
  });

  const existingFindings = (input.existing?.findings ?? []).map((f) => ({
    ...f,
    origin: f.origin ?? ("model" as const),
  }));

  const merged: SecurityFinding[] = [...existingFindings];
  for (const sig of signalFindings) {
    if (!merged.some((m) => m.id === sig.id)) {
      merged.push(sig);
    }
  }

  const origin: SecurityFindingsArtifact["origin"] =
    signalFindings.length > 0 || input.testOutput ? "signals" : input.existing ? "model" : "baseline";
  const blocked = hasBlockingSecurityFinding(merged);

  if (merged.length === 0) {
    merged.push({
      id: "SEC-001",
      severity: "info",
      title: input.testOutput
        ? "Automated signal scan completed with no security findings"
        : "Baseline security review completed (no execution signals captured)",
      description: input.testOutput
        ? "Scanned captured test execution output and generated workspace deliverables."
        : "No test output signals were available; model/baseline review recorded.",
      mitigation: "Continue automated SAST/DAST scanning in CI.",
      resolved: true,
      origin: origin === "signals" ? "signal" : "baseline",
    });
  }

  return {
    kind: "security-findings",
    runId: input.runId,
    approved: !blocked && (input.existing ? input.existing.approved : true),
    findings: merged,
    provenance: origin === "signals" ? "signals" : input.existing?.provenance ?? "baseline",
    origin,
    ...(blocked
      ? {
          note: "Blocked by unresolved critical/high security finding(s).",
        }
      : {}),
  };
}

/**
 * Returns blocking reasons for G3.n / G4 when an unresolved critical/high
 * finding exists or the security-findings artifact is not approved.
 */
export function securityGateBlockers(manifest: ArtifactManifest): string[] {
  const blockers: string[] = [];
  const chosen = securityOf(manifest);
  const allSecurityFiles = manifest.files.filter((f) => f.kind === "security-findings");

  for (const file of allSecurityFiles) {
    if (!file.valid) {
      blockers.push(`Invalid security-findings artifact (${file.file}): ${file.error ?? "schema validation failed"}`);
    }
  }

  if (!chosen) return blockers;

  const unresolvedHigh = chosen.findings.filter(
    (f) => (f.severity === "critical" || f.severity === "high") && !f.resolved,
  );
  for (const f of unresolvedHigh) {
    blockers.push(`${f.severity.toUpperCase()} unresolved finding ${f.id}: ${f.title}`);
  }
  if (!chosen.approved && unresolvedHigh.length === 0) {
    blockers.push("security-findings artifact has approved=false");
  }
  return blockers;
}

/** Honest warnings surfaced on gate G3.n / G4 when test evidence is missing or unverified. */
export function testEvidenceWarnings(manifest: ArtifactManifest): string[] {
  const warnings: string[] = [];
  const tests = testResultsOf(manifest);
  if (!tests) {
    warnings.push("No test-results artifact recorded.");
    return warnings;
  }
  if (tests.provenance === "execution unavailable" || tests.executed === false) {
    warnings.push(`Test execution unavailable${tests.note ? `: ${tests.note}` : " — 0 real tests executed"}`);
  } else if (!tests.tddVerified) {
    warnings.push("TDD RED-before-GREEN was NOT verified (first execution had no RED failure or GREEN did not pass).");
  }
  if (tests.failed > 0) {
    warnings.push(`${tests.failed} test(s) failed in the latest run.`);
  }
  return warnings;
}
