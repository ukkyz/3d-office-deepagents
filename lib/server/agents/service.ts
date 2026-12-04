// Read/write services shared by the /api/runs route handlers and the CLI.
// Keeps route handlers thin and lets tests exercise the same code without HTTP.
import fs from "node:fs";
import path from "node:path";
import { RunManager, runsRoot } from "./runs";
import { collectArtifacts, type ArtifactManifest } from "./artifacts";
import { buildPlaybook, persistPlaybook, type PlaybookFiles } from "./playbook";
import type { GateState, RunMetadata } from "./schemas";

export type RunListEntry = {
  runId: string;
  title: string;
  status: RunMetadata["status"];
  requestType: RunMetadata["requestType"];
  iterations: number;
  createdAt: string;
  updatedAt: string;
  summary?: string;
  error?: string;
  autoApprove: boolean;
  gates: { id: string; name: string; status: GateState["status"]; attempt: number; reviewer: string | null }[];
  awaitingGateId: string | null;
  artifactCount: number;
  complete: boolean;
};

export type RunDetailView = {
  run: RunMetadata;
  manifest: ArtifactManifest;
  artifacts: { path: string; kind: string | null; valid: boolean; bytes: number; error?: string }[];
  trace: { event?: string; ts?: string; [key: string]: unknown }[];
  awaitingGateId: string | null;
};

export function runStore(root?: string): RunManager {
  return new RunManager(root ?? runsRoot());
}

function detailFor(run: RunMetadata, manifest: ArtifactManifest): RunListEntry {
  const awaiting = run.gates.find((g) => g.status === "awaiting_approval") ?? null;
  return {
    runId: run.runId,
    title: run.title,
    status: run.status,
    requestType: run.requestType,
    iterations: run.iterations,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.summary ? { summary: run.summary } : {}),
    ...(run.error ? { error: run.error } : {}),
    autoApprove: run.autoApprove,
    gates: run.gates.map((g) => ({
      id: g.id,
      name: g.name,
      status: g.status,
      attempt: g.attempt,
      reviewer: g.decision?.reviewer ?? null,
    })),
    awaitingGateId: run.currentGateId ?? awaiting?.id ?? null,
    artifactCount: manifest.files.length,
    complete: manifest.complete,
  };
}

export function listRunEntries(root?: string): { runs: RunListEntry[]; counts: Record<string, number> } {
  const manager = runStore(root);
  const runs = manager.listRuns();
  const counts: Record<string, number> = {};
  const entries = runs.map((run) => {
    counts[run.status] = (counts[run.status] ?? 0) + 1;
    const manifest = collectArtifacts(manager.runDir(run.runId), run.runId);
    return detailFor(run, manifest);
  });
  return { runs: entries, counts };
}

export function getRunDetail(runId: string, root?: string): RunDetailView | null {
  const manager = runStore(root);
  const run = manager.tryLoadRun(runId);
  if (!run) return null;
  const dir = manager.runDir(runId);
  const manifest = collectArtifacts(dir, runId);
  const awaiting = run.gates.find((g) => g.status === "awaiting_approval") ?? null;
  return {
    run,
    manifest,
    artifacts: manifest.files.map((f) => ({
      path: f.path,
      kind: f.kind,
      valid: f.valid,
      bytes: f.bytes,
      ...(f.error ? { error: f.error } : {}),
    })),
    trace: manager.readTrace(runId, 200),
    awaitingGateId: run.currentGateId ?? awaiting?.id ?? null,
  };
}

export type ArtifactListView = {
  runId: string;
  manifest: ArtifactManifest;
  entries: {
    path: string;
    file: string;
    kind: string | null;
    valid: boolean;
    bytes: number;
    error?: string;
    content: unknown;
  }[];
  playbook: { markdown: string; feature: string; spec: string; config: string; manifestJson: string; warnings: string[] };
};

export function getRunArtifacts(runId: string, root?: string): ArtifactListView | null {
  const manager = runStore(root);
  const run = manager.tryLoadRun(runId);
  if (!run) return null;
  const dir = manager.runDir(runId);
  const manifest = collectArtifacts(dir, runId);
  const playbook = buildPlaybook({ run, runDir: dir, manifest });
  return {
    runId,
    manifest,
    entries: manifest.files.map((f) => {
      let content: unknown = null;
      try {
        content = JSON.parse(fs.readFileSync(path.join(dir, "artifacts", ...f.file.split("/")), "utf8"));
      } catch {
        content = null;
      }
      return {
        path: f.path,
        file: f.file,
        kind: f.kind,
        valid: f.valid,
        bytes: f.bytes,
        ...(f.error ? { error: f.error } : {}),
        content,
      };
    }),
    playbook: {
      markdown: playbook.playbook,
      feature: playbook.feature,
      spec: playbook.spec,
      config: playbook.config,
      manifestJson: playbook.manifestJson,
      warnings: playbook.warnings,
    },
  };
}

/** Builds (and persists) the bundle for a run; returns bytes + file name. */
export function getRunBundle(runId: string, root?: string): { playbook: PlaybookFiles; zipName: string; bytes: Buffer } | null {
  const manager = runStore(root);
  const run = manager.tryLoadRun(runId);
  if (!run) return null;
  const dir = manager.runDir(runId);
  const playbook = buildPlaybook({ run, runDir: dir });
  try {
    persistPlaybook(dir, playbook);
  } catch {
    // A read-only run directory must not break the download.
  }
  return { playbook, zipName: playbook.zipName, bytes: Buffer.from(playbook.zip) };
}
