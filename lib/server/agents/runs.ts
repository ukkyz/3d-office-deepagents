import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact";
import { RunMetadataSchema, type RunMetadata } from "./schemas";

export function defaultRunsRoot(): string {
  return path.join(process.cwd(), "runs");
}

export function makeRunId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "run";
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const rand = crypto.randomBytes(2).toString("hex");
  return `${stamp}-${slug}-${rand}`;
}

export class RunManager {
  readonly root: string;

  constructor(root: string = defaultRunsRoot()) {
    this.root = path.resolve(root);
  }

  runDir(runId: string): string {
    const safeId = path.basename(runId);
    if (!safeId || safeId !== runId) {
      throw new Error(`Invalid runId "${runId}"`);
    }
    return path.join(this.root, safeId);
  }

  createRun(input: {
    runId?: string;
    title: string;
    requestType?: "new-app" | "enhancement" | "bugfix";
    iterations?: number;
    status?: RunMetadata["status"];
  }): { run: RunMetadata; dir: string } {
    const runId = input.runId ?? makeRunId(input.title);
    const dir = this.runDir(runId);
    fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
    const now = new Date().toISOString();
    const run = RunMetadataSchema.parse({
      runId,
      title: input.title,
      requestType: input.requestType ?? "new-app",
      iterations: input.iterations ?? 1,
      status: input.status ?? "pending",
      createdAt: now,
      updatedAt: now,
      agentsInvolved: [],
      artifacts: [],
    });
    fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(run, null, 2) + "\n", "utf8");
    return { run, dir };
  }

  loadRun(runId: string): RunMetadata {
    const file = path.join(this.runDir(runId), "run.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return RunMetadataSchema.parse(raw);
  }

  updateRun(runId: string, patch: Partial<Omit<RunMetadata, "runId" | "createdAt">>): RunMetadata {
    const current = this.loadRun(runId);
    const next = RunMetadataSchema.parse({
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
    fs.writeFileSync(path.join(this.runDir(runId), "run.json"), JSON.stringify(next, null, 2) + "\n", "utf8");
    return next;
  }

  appendTrace(runId: string, event: Record<string, unknown>, secrets: string[] = []): void {
    const line = redactSecrets(
      JSON.stringify({
        ts: new Date().toISOString(),
        ...event,
      }),
      secrets,
    );
    fs.appendFileSync(path.join(this.runDir(runId), "trace.jsonl"), line + "\n", "utf8");
  }

  listRuns(): RunMetadata[] {
    if (!fs.existsSync(this.root)) return [];
    const entries = fs.readdirSync(this.root, { withFileTypes: true });
    const runs: RunMetadata[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const metaPath = path.join(this.root, entry.name, "run.json");
      if (!fs.existsSync(metaPath)) continue;
      try {
        runs.push(RunMetadataSchema.parse(JSON.parse(fs.readFileSync(metaPath, "utf8"))));
      } catch {
        // Ignore malformed run directories
      }
    }
    return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
