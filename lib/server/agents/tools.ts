import fs from "node:fs";
import path from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { ArtifactSchema } from "./schemas";
import { createTestRunner, type TestExecutionResult, type TestRunner } from "./test-runner";

/**
 * Resolves a relative path inside `runDir` and rejects any traversal outside it.
 */
export function resolveRunPath(runDir: string, relativePath: string): string {
  const root = path.resolve(runDir);
  const cleaned = relativePath.replace(/^[/\\]+/, "");
  const target = path.resolve(root, cleaned);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path "${relativePath}" escapes the active run workspace`);
  }
  return target;
}

export function createRunArtifactTools(runDir: string, onArtifactWritten?: (relPath: string) => void) {
  const writeArtifactTool = tool(
    async ({ filePath, artifact }) => {
      const parsed = ArtifactSchema.parse(artifact);
      const target = resolveRunPath(runDir, path.posix.join("artifacts", filePath));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(parsed, null, 2) + "\n", "utf8");
      const rel = path.relative(path.resolve(runDir), target).replace(/\\/g, "/");
      onArtifactWritten?.(rel);
      return JSON.stringify({ ok: true, path: rel, kind: parsed.kind });
    },
    {
      name: "write_run_artifact",
      description:
        "Validate and write a structured SDLC artifact (requirements, acceptance-criteria, architecture, test-results, security-findings, or phase-output) into the active run's artifacts/ directory.",
      schema: z.object({
        filePath: z.string().min(1).describe("Relative filename inside artifacts/, e.g. 'requirements.json'"),
        artifact: ArtifactSchema,
      }),
    },
  );

  const readArtifactTool = tool(
    async ({ filePath }) => {
      const target = resolveRunPath(runDir, path.posix.join("artifacts", filePath));
      if (!fs.existsSync(target)) {
        return JSON.stringify({ ok: false, error: `Artifact not found: ${filePath}` });
      }
      return fs.readFileSync(target, "utf8");
    },
    {
      name: "read_run_artifact",
      description: "Read a structured SDLC artifact from the active run's artifacts/ directory.",
      schema: z.object({
        filePath: z.string().min(1).describe("Relative filename inside artifacts/, e.g. 'requirements.json'"),
      }),
    },
  );

  const listArtifactsTool = tool(
    async () => {
      const artifactsDir = resolveRunPath(runDir, "artifacts");
      if (!fs.existsSync(artifactsDir)) {
        return JSON.stringify({ artifacts: [] });
      }
      const entries = fs.readdirSync(artifactsDir).sort();
      return JSON.stringify({ artifacts: entries });
    },
    {
      name: "list_run_artifacts",
      description: "List all structured SDLC artifacts written in the active run's artifacts/ directory.",
      schema: z.object({}),
    },
  );

  return [writeArtifactTool, readArtifactTool, listArtifactsTool];
}

export type RunTestsToolOptions = {
  runId: string;
  runDir: string;
  runner?: TestRunner;
  defaultTargetUrl?: string;
  secrets?: string[];
  signal?: AbortSignal;
  onTestResult?: (specPath: string, result: TestExecutionResult) => void;
};

/**
 * Sandboxed Playwright test execution tool. Bound only to QA agents (Qori,
 * Tari, Fajar). Writes nothing directly — callers persist `test-results`
 * through `write_run_artifact` or the phase executor.
 */
export function createRunTestsTool(options: RunTestsToolOptions) {
  const runner = options.runner ?? createTestRunner();
  return tool(
    async ({ specPaths, grep, targetUrl, phase }) => {
      const effectiveUrl = targetUrl ?? options.defaultTargetUrl ?? process.env.BASE_URL ?? "http://127.0.0.1:3000";
      const results: { specPath: string; result: TestExecutionResult }[] = [];

      for (const specPath of specPaths) {
        // Validate path stays inside the active run directory before running.
        const resolved = resolveRunPath(options.runDir, specPath);
        const rel = path.relative(path.resolve(options.runDir), resolved).replace(/\\/g, "/");
        const res = await runner.run({
          runId: options.runId,
          runDir: options.runDir,
          specPath: rel,
          targetUrl: effectiveUrl,
          grep,
          phase,
          secrets: options.secrets,
          signal: options.signal,
        });
        options.onTestResult?.(rel, res);
        results.push({ specPath: rel, result: res });
      }

      const executed = results.some((r) => r.result.executed);
      const aggregated = {
        ok: results.every((r) => r.result.ok),
        executed,
        provenance: executed ? "real" : "execution unavailable",
        kind: runner.kind,
        total: results.reduce((sum, r) => sum + r.result.total, 0),
        passed: results.reduce((sum, r) => sum + r.result.passed, 0),
        failed: results.reduce((sum, r) => sum + r.result.failed, 0),
        durationMs: results.reduce((sum, r) => sum + r.result.durationMs, 0),
        results: results.map(({ specPath, result }) => ({
          specPath,
          status: result.status,
          executed: result.executed,
          total: result.total,
          passed: result.passed,
          failed: result.failed,
          durationMs: result.durationMs,
          cases: result.cases,
          stdout: result.stdout,
          stderr: result.stderr,
          ...(result.error ? { error: result.error } : {}),
        })),
      };
      return JSON.stringify(aggregated);
    },
    {
      name: "run_tests",
      description:
        "Execute Playwright test spec(s) inside the active run workspace in a sandboxed test runner against a target base URL. Gate-relevant (G3.n): returns structured pass/fail results and redacted output without writing artifacts directly.",
      schema: z.object({
        specPaths: z
          .array(z.string().min(1))
          .min(1)
          .describe("Relative spec path(s) inside the run workspace, e.g. ['playbook/run.spec.js']"),
        grep: z
          .string()
          .optional()
          .describe("Optional Playwright --grep tag or pattern, e.g. '@G3.1' or '@AC-01'"),
        targetUrl: z
          .string()
          .url()
          .optional()
          .describe("Target application base URL (must satisfy server allowlist)"),
        phase: z.enum(["RED", "GREEN"]).optional().describe("TDD phase being observed (RED or GREEN)"),
      }),
    },
  );
}
