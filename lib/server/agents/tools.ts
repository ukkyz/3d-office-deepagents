import fs from "node:fs";
import path from "node:path";
import type { RunnableConfig } from "@langchain/core/runnables";
import { tool } from "@langchain/core/tools";
import { getConfig } from "@langchain/langgraph";
import { z } from "zod";
import { ArtifactSchema } from "./schemas";
import { createTestRunner, type TestExecutionResult, type TestRunner } from "./test-runner";

const PROTECTED_CONTROL_FILES = new Set(["run.json", "trace.jsonl", "events.jsonl"]);

function assertNoSymlinkEscape(rootReal: string, candidatePath: string, originalInput: string): void {
  // Walk up from candidatePath to find the deepest existing path on disk and resolve symlinks.
  let probe = candidatePath;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const resolvedReal = fs.realpathSync(probe);
    if (resolvedReal !== rootReal && !resolvedReal.startsWith(rootReal + path.sep)) {
      throw new Error(`Path "${originalInput}" escapes the active run workspace via symlink`);
    }
  }
}

/**
 * Resolves a relative path inside `runDir` and rejects absolute paths, null bytes,
 * `..` segments, protected control files, and symlink escapes outside `runDir`.
 */
export function resolveRunPath(
  runDir: string,
  relativePath: string,
  options: { forbidControlFiles?: boolean } = {},
): string {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw new Error("Path must be a non-empty relative path");
  }
  if (relativePath.includes("\0")) {
    throw new Error("Path must not contain null bytes");
  }
  if (path.isAbsolute(relativePath) || /^[A-Za-z]:[/\\]/.test(relativePath) || relativePath.startsWith("\\\\")) {
    throw new Error(`Absolute path "${relativePath}" is not permitted inside run tools`);
  }

  const normalizedSegments = relativePath.split(/[/\\]+/).filter(Boolean);
  if (normalizedSegments.includes("..")) {
    throw new Error(`Path "${relativePath}" escapes the active run workspace`);
  }

  const root = path.resolve(runDir);
  const rootReal = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const target = path.resolve(root, normalizedSegments.join(path.sep));

  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path "${relativePath}" escapes the active run workspace`);
  }

  assertNoSymlinkEscape(rootReal, target, relativePath);

  const relPosix = path.relative(root, target).replace(/\\/g, "/");
  if ((options.forbidControlFiles ?? true) && PROTECTED_CONTROL_FILES.has(relPosix)) {
    throw new Error(`Path "${relativePath}" targets protected run control state`);
  }

  return target;
}

/**
 * Resolves an artifact filename strictly within `<runDir>/artifacts/*.json`.
 * Rejects `..`, subdirectories escaping `artifacts/`, non-JSON extensions, and symlinks.
 */
export function resolveArtifactPath(runDir: string, filePath: string): string {
  if (typeof filePath !== "string" || !filePath.trim()) {
    throw new Error("Artifact filePath must not be empty");
  }
  if (filePath.includes("\0")) {
    throw new Error("Artifact filePath must not contain null bytes");
  }
  if (path.isAbsolute(filePath) || /^[A-Za-z]:[/\\]/.test(filePath)) {
    throw new Error(`Artifact filePath "${filePath}" must be relative to artifacts/`);
  }

  const segments = filePath.split(/[/\\]+/).filter(Boolean);
  if (segments.length === 0 || segments.includes("..") || segments.includes(".")) {
    throw new Error(`Artifact filePath "${filePath}" escapes artifacts/`);
  }

  // Allow optional leading "artifacts/" prefix if a model passes "artifacts/requirements.json",
  // while keeping the resolved file strictly inside `<runDir>/artifacts`.
  const innerSegments = segments[0] === "artifacts" ? segments.slice(1) : segments;
  if (innerSegments.length === 0) {
    throw new Error(`Artifact filePath "${filePath}" must name a JSON file inside artifacts/`);
  }
  const leaf = innerSegments[innerSegments.length - 1];
  if (!leaf.endsWith(".json") || leaf.startsWith(".")) {
    throw new Error(`Artifact filePath "${filePath}" must end with .json`);
  }

  const root = path.resolve(runDir);
  const rootReal = fs.existsSync(root) ? fs.realpathSync(root) : root;
  const artifactsRoot = path.resolve(root, "artifacts");
  const target = path.resolve(artifactsRoot, innerSegments.join(path.sep));

  if (!target.startsWith(artifactsRoot + path.sep)) {
    throw new Error(`Artifact filePath "${filePath}" escapes artifacts/`);
  }

  assertNoSymlinkEscape(rootReal, target, filePath);
  if (fs.existsSync(target) && fs.lstatSync(target).isSymbolicLink()) {
    throw new Error(`Artifact filePath "${filePath}" cannot target a symbolic link`);
  }

  return target;
}

function emitCustomEvent(config: RunnableConfig | undefined, event: Record<string, unknown>): void {
  try {
    const writer =
      (config as { writer?: (chunk: unknown) => void } | undefined)?.writer ??
      (getConfig() as { writer?: (chunk: unknown) => void } | undefined)?.writer;
    writer?.(event);
  } catch {
    // Outside a streaming LangGraph context getConfig() may be unavailable; ignore cleanly.
  }
}

export function createRunArtifactTools(runDir: string, onArtifactWritten?: (relPath: string) => void) {
  const writeArtifactTool = tool(
    async ({ filePath, artifact }, config) => {
      const parsed = ArtifactSchema.parse(artifact);
      const target = resolveArtifactPath(runDir, filePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify(parsed, null, 2) + "\n", "utf8");
      const rel = path.relative(path.resolve(runDir), target).replace(/\\/g, "/");
      onArtifactWritten?.(rel);
      emitCustomEvent(config, {
        kind: "office.artifact",
        path: rel,
        artifactKind: parsed.kind,
      });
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
      const target = resolveArtifactPath(runDir, filePath);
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
      const artifactsDir = path.resolve(runDir, "artifacts");
      if (!fs.existsSync(artifactsDir)) {
        return JSON.stringify({ artifacts: [] });
      }
      const entries = fs
        .readdirSync(artifactsDir)
        .filter((f) => f.endsWith(".json"))
        .sort();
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
    async ({ specPaths, grep, targetUrl, phase }, config) => {
      const effectiveUrl = targetUrl ?? options.defaultTargetUrl ?? process.env.BASE_URL ?? "http://127.0.0.1:3000";
      const results: { specPath: string; result: TestExecutionResult }[] = [];

      emitCustomEvent(config, {
        kind: "office.tests.started",
        specCount: specPaths.length,
        phase: phase ?? null,
      });

      for (const specPath of specPaths) {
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

      emitCustomEvent(config, {
        kind: "office.tests.completed",
        phase: phase ?? null,
        executed: aggregated.executed,
        total: aggregated.total,
        passed: aggregated.passed,
        failed: aggregated.failed,
      });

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
