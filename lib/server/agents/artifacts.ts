// Phase 5: structured artifact pipeline.
//
// Reads everything the agents persisted under `runs/<runId>/artifacts/`,
// validates it against the zod schemas in schemas.ts and produces a manifest
// that the playbook generator, the console and the ZIP bundle all consume.
// Pure filesystem + schema work: no model calls, no network.
import fs from "node:fs";
import path from "node:path";
import {
  ArtifactSchema,
  CORE_ARTIFACT_KINDS,
  type Artifact,
  type CoreArtifactKind,
} from "./schemas";

export type ArtifactFile = {
  /** Path relative to the run directory, e.g. `artifacts/requirements.json`. */
  path: string;
  /** Path relative to `artifacts/`, e.g. `requirements.json`. */
  file: string;
  kind: CoreArtifactKind | null;
  valid: boolean;
  bytes: number;
  error?: string;
};

export type ArtifactValidation = {
  kind: CoreArtifactKind;
  /** Whether at least one file of this kind exists and parses. */
  present: boolean;
  /** The artifact that "wins" when several files exist (last by sorted filename). */
  chosen: Artifact | null;
  files: string[];
  issues: string[];
};

export type ArtifactManifest = {
  runId: string;
  generatedAt: string;
  /** Every JSON file found under artifacts/, valid or not. */
  files: ArtifactFile[];
  /** Per-kind validation, always all six core kinds in a stable order. */
  kinds: ArtifactValidation[];
  /** True when all six core kinds are present and valid. */
  complete: boolean;
  missing: CoreArtifactKind[];
  invalid: { file: string; error: string }[];
};

export function artifactsDir(runDir: string): string {
  return path.join(runDir, "artifacts");
}

function listJsonFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string, prefix: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && entry.name.endsWith(".json")) out.push(rel);
    }
  };
  walk(dir, "");
  return out.sort();
}

function kindFromFilename(file: string): CoreArtifactKind | null {
  const base = path.posix.basename(file).replace(/\.json$/i, "");
  for (const kind of CORE_ARTIFACT_KINDS) {
    if (base === kind || base.startsWith(`${kind}-`) || base.startsWith(`${kind}_`) || base === `${kind}.v1`) {
      return kind;
    }
  }
  return null;
}

/**
 * Collects and validates the artifacts of one run. Deterministic: the same
 * directory always yields the same manifest (bar `generatedAt`).
 */
export function collectArtifacts(runDir: string, runId: string): ArtifactManifest {
  const dir = artifactsDir(runDir);
  const files: ArtifactFile[] = [];
  const parsedByKind = new Map<CoreArtifactKind, { file: string; artifact: Artifact }[]>();
  for (const kind of CORE_ARTIFACT_KINDS) parsedByKind.set(kind, []);

  for (const file of listJsonFiles(dir)) {
    const full = path.join(dir, ...file.split("/"));
    const relPath = path.posix.join("artifacts", file);
    let bytes = 0;
    try {
      bytes = fs.statSync(full).size;
    } catch {
      bytes = 0;
    }
    const fallbackKind = kindFromFilename(file);
    try {
      const raw = JSON.parse(fs.readFileSync(full, "utf8"));
      const parsed = ArtifactSchema.parse(raw);
      const kind = parsed.kind as CoreArtifactKind;
      files.push({ path: relPath, file, kind, valid: true, bytes });
      const list = parsedByKind.get(kind) ?? [];
      list.push({ file: relPath, artifact: parsed });
      parsedByKind.set(kind, list);
    } catch (err) {
      files.push({
        path: relPath,
        file,
        kind: fallbackKind,
        valid: false,
        bytes,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const kinds: ArtifactValidation[] = CORE_ARTIFACT_KINDS.map((kind) => {
    const matches = parsedByKind.get(kind) ?? [];
    const sorted = [...matches].sort((a, b) => a.file.localeCompare(b.file));
    return {
      kind,
      present: sorted.length > 0,
      chosen: sorted.length ? sorted[sorted.length - 1].artifact : null,
      files: sorted.map((m) => m.file),
      issues: [],
    };
  });

  const missing = kinds.filter((k) => !k.present).map((k) => k.kind);
  const invalid = files.filter((f) => !f.valid).map((f) => ({ file: f.path, error: f.error ?? "invalid" }));

  return {
    runId,
    generatedAt: new Date().toISOString(),
    files,
    kinds,
    complete: missing.length === 0,
    missing,
    invalid,
  };
}

/** The chosen artifact of a kind, or null. */
export function artifactOf<T extends Artifact = Artifact>(manifest: ArtifactManifest, kind: CoreArtifactKind): T | null {
  const entry = manifest.kinds.find((k) => k.kind === kind);
  return (entry?.chosen as T | null | undefined) ?? null;
}

export function missingKinds(manifest: ArtifactManifest): CoreArtifactKind[] {
  return manifest.missing;
}

/** Narrowed helpers so callers do not repeat discriminated-union casts. */
export function requirementsOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "requirements");
  return a && a.kind === "requirements" ? a : null;
}

export function acceptanceOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "acceptance-criteria");
  return a && a.kind === "acceptance-criteria" ? a : null;
}

export function architectureOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "architecture");
  return a && a.kind === "architecture" ? a : null;
}

export function testResultsOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "test-results");
  return a && a.kind === "test-results" ? a : null;
}

export function securityOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "security-findings");
  return a && a.kind === "security-findings" ? a : null;
}

export function phaseOutputOf(manifest: ArtifactManifest) {
  const a = artifactOf(manifest, "phase-output");
  return a && a.kind === "phase-output" ? a : null;
}

/** Human-readable list for the run summary / gate checklist. */
export function describeManifest(manifest: ArtifactManifest): string {
  return CORE_ARTIFACT_KINDS.map((kind) => {
    const entry = manifest.kinds.find((k) => k.kind === kind);
    return `${kind}: ${entry?.present ? `ok (${entry.files.join(", ")})` : "missing"}`;
  }).join(" · ");
}
