import fs from "node:fs";
import path from "node:path";
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import { ArtifactSchema } from "./schemas";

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
