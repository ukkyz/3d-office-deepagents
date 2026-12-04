import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact";
import { initialGates, initialPhases } from "./gates";
import {
  RunMetadataSchema,
  type GateDecision,
  type GateState,
  type RunMetadata,
} from "./schemas";

export function defaultRunsRoot(): string {
  return path.join(process.cwd(), "runs");
}

/** `DEEPAGENTS_RUNS_DIR` lets tests and deployments relocate the run store. */
export function runsRoot(): string {
  return process.env.DEEPAGENTS_RUNS_DIR?.trim() || defaultRunsRoot();
}

export function runManager(root: string = runsRoot()): RunManager {
  return new RunManager(root);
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

export function isValidRunId(runId: string): boolean {
  return Boolean(runId) && path.basename(runId) === runId && !path.isAbsolute(runId) && !runId.includes("..");
}

export class RunManager {
  readonly root: string;
  /** Known secret values redacted from every write. */
  secrets: string[];

  constructor(root: string = defaultRunsRoot(), secrets: string[] = []) {
    this.root = path.resolve(root);
    this.secrets = secrets;
  }

  /** Records the run this manager instance is operating on (diagnostics only). */
  bind(runId: string): RunManager {
    this.boundRunId = runId;
    return this;
  }

  /** The run id this manager instance last operated on, if any. */
  boundRunId?: string;

  withSecrets(secrets: string[]): RunManager {
    this.secrets = secrets;
    return this;
  }

  runDir(runId: string): string {
    if (!isValidRunId(runId)) {
      throw new Error(`Invalid runId "${runId}"`);
    }
    return path.join(this.root, runId);
  }

  exists(runId: string): boolean {
    return isValidRunId(runId) && fs.existsSync(path.join(this.runDir(runId), "run.json"));
  }

  createRun(input: {
    runId?: string;
    title: string;
    requestType?: "new-app" | "enhancement" | "bugfix";
    iterations?: number;
    status?: RunMetadata["status"];
    autoApprove?: boolean;
    maxGateAttempts?: number;
    budget?: RunMetadata["budget"];
  }): { run: RunMetadata; dir: string } {
    const runId = input.runId ?? makeRunId(input.title);
    const dir = this.runDir(runId);
    fs.mkdirSync(path.join(dir, "artifacts"), { recursive: true });
    const now = new Date().toISOString();
    const iterations = input.iterations ?? 1;
    const run = RunMetadataSchema.parse({
      runId,
      title: input.title,
      requestType: input.requestType ?? "new-app",
      iterations,
      status: input.status ?? "pending",
      createdAt: now,
      updatedAt: now,
      agentsInvolved: [],
      artifacts: [],
      gates: initialGates(iterations),
      phases: initialPhases(iterations),
      stepIndex: 0,
      currentGateId: null,
      autoApprove: input.autoApprove ?? false,
      maxGateAttempts: input.maxGateAttempts ?? 3,
      checkpoints: [],
      ...(input.budget ? { budget: input.budget } : {}),
    });
    this.writeRun(run);
    return { run, dir };
  }

  loadRun(runId: string): RunMetadata {
    const file = path.join(this.runDir(runId), "run.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    return RunMetadataSchema.parse(raw);
  }

  /** Returns null instead of throwing for unknown/malformed runs. */
  tryLoadRun(runId: string): RunMetadata | null {
    try {
      return this.loadRun(runId);
    } catch {
      return null;
    }
  }

  updateRun(runId: string, patch: Partial<Omit<RunMetadata, "runId" | "createdAt">>): RunMetadata {
    const current = this.loadRun(runId);
    const next = RunMetadataSchema.parse({
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    });
    this.writeRun(next);
    return next;
  }

  /** Applies a function to the persisted metadata and writes the result. */
  mutateRun(runId: string, mutator: (run: RunMetadata) => RunMetadata | void): RunMetadata {
    const current = this.loadRun(runId);
    const mutated = mutator(current) ?? current;
    const next = RunMetadataSchema.parse({ ...mutated, updatedAt: new Date().toISOString() });
    this.writeRun(next);
    return next;
  }

  private writeRun(run: RunMetadata): void {
    const target = path.join(this.runDir(run.runId), "run.json");
    const body = redactSecrets(JSON.stringify(run, null, 2), this.secrets);
    fs.writeFileSync(target, body + "\n", "utf8");
  }

  appendTrace(runId: string, event: Record<string, unknown>, secrets: string[] = []): void {
    const line = redactSecrets(
      JSON.stringify({
        ts: new Date().toISOString(),
        ...event,
      }),
      [...this.secrets, ...secrets],
    );
    fs.appendFileSync(path.join(this.runDir(runId), "trace.jsonl"), line + "\n", "utf8");
  }

  readTrace(runId: string, limit = 500): Record<string, unknown>[] {
    const file = path.join(this.runDir(runId), "trace.jsonl");
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    return lines.slice(-limit).map((line) => {
      try {
        return JSON.parse(line) as Record<string, unknown>;
      } catch {
        return { unparsable: line.slice(0, 400) };
      }
    });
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

/* ------------------------------------------------------------------ */
/* Gate helpers shared by the runner, the API and the CLI              */
/* ------------------------------------------------------------------ */

export function findGate(run: RunMetadata, gateId: string | null | undefined): GateState {
  if (!gateId) throw new Error("No gate id supplied and the run has no gate awaiting approval");
  const gate = run.gates.find((g) => g.id === gateId);
  if (!gate) throw new Error(`Unknown gate "${gateId}" for run ${run.runId}`);
  return gate;
}

export function gateAwaiting(run: RunMetadata, gateId?: string | null): GateState {
  const gate = findGate(run, gateId ?? run.currentGateId);
  if (gate.status !== "awaiting_approval") {
    throw new Error(`Gate ${gate.id} is "${gate.status}", not "awaiting_approval"`);
  }
  return gate;
}

/** Appends a decision to the gate and its append-only history. */
export function applyGateDecision(
  run: RunMetadata,
  gateId: string,
  decision: GateDecision,
  options: { rework?: boolean } = {},
): RunMetadata {
  const gates = run.gates.map((gate) => {
    if (gate.id !== gateId) return gate;
    const status = decision.decision === "approve" ? ("approved" as const) : ("rejected" as const);
    return {
      ...gate,
      status,
      decidedAt: decision.at,
      decision,
      reviewedAttempt: gate.attempt,
      history: [...gate.history, decision],
      // A rejection that will be worked re-opens the gate as the next attempt.
      attempt: options.rework && decision.decision === "reject" ? gate.attempt + 1 : gate.attempt,
    };
  });
  const phases = run.phases.map((phase) =>
    phase.gateId === gateId && decision.decision === "reject"
      ? { ...phase, status: options.rework ? ("running" as const) : ("rejected" as const) }
      : phase,
  );
  const status: RunMetadata["status"] =
    decision.decision === "approve" ? "running" : options.rework ? "running" : "rejected";
  return { ...run, gates, phases, status, currentGateId: decision.decision === "approve" ? null : gateId };
}

