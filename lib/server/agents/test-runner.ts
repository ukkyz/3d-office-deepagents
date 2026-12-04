// Phase 6: real test execution substrate.
//
// Defines a substrate-agnostic `TestRunner` interface with two implementations:
//   - `LocalTestRunner`: opt-in (`DEEPAGENTS_TEST_EXECUTION=local`) + URL allowlist.
//   - `DockerTestRunner`: isolated `docker run --network none --read-only` container.
//
// Both enforce hard timeouts with process-tree kills, output size caps,
// sanitized child environments, AbortSignal cancellation and secret redaction.
import crypto from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets } from "../redact";
import { buildPlaybook, persistPlaybook } from "./playbook";
import { RunManager, runsRoot } from "./runs";
import {
  TestRunRecordSchema,
  type TestRunCase,
  type TestRunRecord,
} from "./schemas";

export type TestExecutionStatus =
  | "passed"
  | "failed"
  | "unavailable"
  | "timed_out"
  | "cancelled"
  | "error";

export type TestRunInput = {
  runId: string;
  runDir: string;
  specPath: string;
  targetUrl: string;
  grep?: string;
  phase?: "RED" | "GREEN";
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  secrets?: string[];
};

export type TestExecutionResult = {
  ok: boolean;
  executed: boolean;
  kind: "local" | "docker";
  status: TestExecutionStatus;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  cases: TestRunCase[];
  stdout: string;
  stderr: string;
  error?: string;
};

export interface TestRunner {
  readonly kind: "local" | "docker";
  run(input: TestRunInput): Promise<TestExecutionResult>;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_ALLOWED_URLS = ["http://127.0.0.1", "http://localhost"];
export const DEFAULT_DOCKER_IMAGE = "mcr.microsoft.com/playwright:v1.58.0-noble";

function resolveInside(baseDir: string, relativePath: string): string {
  const root = path.resolve(baseDir);
  const cleaned = relativePath.replace(/^[/\\]+/, "");
  const target = path.resolve(root, cleaned);
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error(`Path "${relativePath}" escapes the active run workspace`);
  }
  return target;
}

export function parseAllowedUrls(raw?: string): string[] {
  if (raw === undefined) return DEFAULT_ALLOWED_URLS;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function isTargetUrlAllowed(targetUrl: string, allowlist: string[]): { allowed: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return { allowed: false, reason: `Invalid target URL "${targetUrl}"` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, reason: `Disallowed URL scheme "${parsed.protocol}"` };
  }
  if (!allowlist.length) {
    return { allowed: false, reason: "Target URL allowlist (DEEPAGENTS_TEST_ALLOWED_URLS) is empty" };
  }
  for (const entry of allowlist) {
    let allowedUrl: URL;
    try {
      allowedUrl = new URL(entry);
    } catch {
      continue;
    }
    if (allowedUrl.protocol !== parsed.protocol) continue;
    if (allowedUrl.hostname.toLowerCase() !== parsed.hostname.toLowerCase()) continue;
    // If the allowlist entry specifies a port, require an exact port match; otherwise allow any port on that host.
    if (allowedUrl.port && allowedUrl.port !== parsed.port) continue;
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Target URL "${parsed.origin}" is not in DEEPAGENTS_TEST_ALLOWED_URLS (${allowlist.join(", ")})`,
  };
}

/** Keeps only minimal non-secret environment variables for child test processes. */
export function sanitizedChildEnv(targetUrl: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    LANG: process.env.LANG ?? "C.UTF-8",
    NODE_ENV: "test",
    BASE_URL: targetUrl,
    PLAYWRIGHT_JSON_OUTPUT_NAME: "",
  };
  if (process.env.E2E_PASSWORD) out.E2E_PASSWORD = process.env.E2E_PASSWORD;
  if (process.env.CHROME_PATH) out.CHROME_PATH = process.env.CHROME_PATH;
  return { ...out, ...extra };
}

function collectKnownSecrets(extra: string[] = []): string[] {
  const found = new Set<string>(extra.filter(Boolean));
  for (const [key, val] of Object.entries(process.env)) {
    if (!val || val.length < 4) continue;
    if (/(KEY|SECRET|TOKEN|PASSWORD|HASH)/i.test(key)) {
      found.add(val);
    }
  }
  return [...found];
}

function appendCapped(chunks: Buffer[], chunk: Buffer, currentBytes: { value: number }, maxBytes: number): void {
  if (currentBytes.value >= maxBytes) return;
  const remaining = maxBytes - currentBytes.value;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  currentBytes.value += slice.length;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    // Negative PID signals the entire process group when spawned with `detached: true`.
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already dead
    }
  }
}

type PlaywrightJsonSuite = {
  title?: string;
  specs?: {
    title?: string;
    tags?: string[];
    ok?: boolean;
    tests?: {
      status?: string;
      results?: { status?: string; duration?: number; error?: { message?: string } }[];
    }[];
  }[];
  suites?: PlaywrightJsonSuite[];
};

function extractCriterionAndTestId(title: string, tags: string[] = []): { testId: string; criterionId: string } {
  const acMatch = /\b(AC-\d+)\b/i.exec(title) ?? tags.map((t) => /^@?(AC-\d+)$/i.exec(t)).find(Boolean);
  const tcMatch = /\b(TC-\d+)\b/i.exec(title);
  const firstWord = title.trim().split(/\s+/)[0] || "test";
  return {
    testId: tcMatch?.[1]?.toUpperCase() ?? firstWord,
    criterionId: acMatch?.[1]?.toUpperCase() ?? "AC-01",
  };
}

export function parsePlaywrightJsonOutput(
  stdout: string,
  phase: "RED" | "GREEN",
): { cases: TestRunCase[]; total: number; passed: number; failed: number } | null {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: { suites?: PlaywrightJsonSuite[]; stats?: { expected?: number; unexpected?: number; flaky?: number } };
  try {
    parsed = JSON.parse(stdout.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed.suites)) return null;

  const cases: TestRunCase[] = [];
  const walk = (suite: PlaywrightJsonSuite) => {
    for (const spec of suite.specs ?? []) {
      const title = spec.title ?? "unnamed test";
      const ids = extractCriterionAndTestId(title, spec.tags ?? []);
      const tests = spec.tests ?? [];
      if (!tests.length) {
        const passed = Boolean(spec.ok);
        cases.push({ testId: ids.testId, criterionId: ids.criterionId, title, phase, passed, durationMs: 0 });
        continue;
      }
      for (const t of tests) {
        const last = t.results?.[t.results.length - 1];
        const status = last?.status ?? t.status ?? (spec.ok ? "expected" : "unexpected");
        const passed = status === "passed" || status === "expected";
        const message = last?.error?.message;
        cases.push({
          testId: ids.testId,
          criterionId: ids.criterionId,
          title,
          phase,
          passed,
          durationMs: Math.max(0, Math.round(last?.duration ?? 0)),
          ...(message ? { message } : {}),
        });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const suite of parsed.suites) walk(suite);

  const total = cases.length;
  const passed = cases.filter((c) => c.passed).length;
  const failed = total - passed;
  return { cases, total, passed, failed };
}

type SpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

async function runProcess(
  kind: "local" | "docker",
  spawnSpec: SpawnSpec,
  options: {
    phase: "RED" | "GREEN";
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
    secrets: string[];
    missingBinaryMessage: string;
  },
): Promise<TestExecutionResult> {
  const started = Date.now();
  if (options.signal?.aborted) {
    return {
      ok: false,
      executed: false,
      kind,
      status: "cancelled",
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: 0,
      cases: [],
      stdout: "",
      stderr: "",
      error: "Test execution cancelled before start",
    };
  }

  return new Promise<TestExecutionResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const msg = code === "ENOENT" ? options.missingBinaryMessage : err instanceof Error ? err.message : String(err);
      resolve({
        ok: false,
        executed: false,
        kind,
        status: code === "ENOENT" ? "unavailable" : "error",
        total: 0,
        passed: 0,
        failed: 0,
        durationMs: Date.now() - started,
        cases: [],
        stdout: "",
        stderr: "",
        error: redactSecrets(msg, options.secrets),
      });
      return;
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const outBytes = { value: 0 };
    const errBytes = { value: 0 };
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (result: TestExecutionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => {
      cancelled = true;
      killProcessTree(child);
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child);
    }, options.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => appendCapped(outChunks, chunk, outBytes, options.maxOutputBytes));
    child.stderr?.on("data", (chunk: Buffer) => appendCapped(errChunks, chunk, errBytes, options.maxOutputBytes));

    child.on("error", (err: NodeJS.ErrnoException) => {
      const stdout = redactSecrets(Buffer.concat(outChunks).toString("utf8"), options.secrets);
      const stderr = redactSecrets(Buffer.concat(errChunks).toString("utf8"), options.secrets);
      const msg = err.code === "ENOENT" ? options.missingBinaryMessage : err.message;
      finish({
        ok: false,
        executed: false,
        kind,
        status: err.code === "ENOENT" ? "unavailable" : "error",
        total: 0,
        passed: 0,
        failed: 0,
        durationMs: Date.now() - started,
        cases: [],
        stdout,
        stderr,
        error: redactSecrets(msg, options.secrets),
      });
    });

    child.on("close", (code) => {
      const durationMs = Date.now() - started;
      const stdout = redactSecrets(Buffer.concat(outChunks).toString("utf8"), options.secrets);
      const stderr = redactSecrets(Buffer.concat(errChunks).toString("utf8"), options.secrets);

      if (cancelled) {
        finish({
          ok: false,
          executed: false,
          kind,
          status: "cancelled",
          total: 0,
          passed: 0,
          failed: 0,
          durationMs,
          cases: [],
          stdout,
          stderr,
          error: "Test execution cancelled",
        });
        return;
      }

      if (timedOut) {
        finish({
          ok: false,
          executed: false,
          kind,
          status: "timed_out",
          total: 0,
          passed: 0,
          failed: 0,
          durationMs,
          cases: [],
          stdout,
          stderr,
          error: `Test runner timed out after ${options.timeoutMs} ms`,
        });
        return;
      }

      const parsed = parsePlaywrightJsonOutput(stdout, options.phase);
      if (parsed) {
        const redactedCases = parsed.cases.map((c) => ({
          ...c,
          ...(c.message ? { message: redactSecrets(c.message, options.secrets) } : {}),
        }));
        const ok = code === 0 && parsed.failed === 0;
        finish({
          ok,
          executed: true,
          kind,
          status: ok ? "passed" : "failed",
          total: parsed.total,
          passed: parsed.passed,
          failed: parsed.failed,
          durationMs,
          cases: redactedCases,
          stdout,
          stderr,
          ...(ok ? {} : { error: stderr.trim() || `Tests exited with code ${code ?? 1}` }),
        });
        return;
      }

      // Non-JSON exit fallback: report pass/fail truthfully from exit code.
      const ok = code === 0;
      finish({
        ok,
        executed: true,
        kind,
        status: ok ? "passed" : "failed",
        total: ok ? 1 : 0,
        passed: ok ? 1 : 0,
        failed: ok ? 0 : 1,
        durationMs,
        cases: [],
        stdout,
        stderr,
        ...(ok ? {} : { error: stderr.trim() || `Test runner exited with code ${code ?? 1}` }),
      });
    });
  });
}

export type LocalTestRunnerOptions = {
  enabled?: boolean;
  allowedUrls?: string[];
  /** Custom command override for tests/stub runners (defaults to `npx`). */
  command?: string;
  /** Builds argv passed to `command` (defaults to Playwright CLI args). */
  buildArgs?: (ctx: { specFile: string; targetUrl: string; grep?: string; phase: "RED" | "GREEN" }) => string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export class LocalTestRunner implements TestRunner {
  readonly kind = "local" as const;
  private readonly enabled: boolean;
  private readonly allowedUrls: string[];
  private readonly command: string;
  private readonly buildArgs?: LocalTestRunnerOptions["buildArgs"];
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;

  constructor(options: LocalTestRunnerOptions = {}) {
    this.enabled = options.enabled ?? process.env.DEEPAGENTS_TEST_EXECUTION === "local";
    this.allowedUrls = options.allowedUrls ?? parseAllowedUrls(process.env.DEEPAGENTS_TEST_ALLOWED_URLS);
    this.command = options.command ?? "npx";
    this.buildArgs = options.buildArgs;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  async run(input: TestRunInput): Promise<TestExecutionResult> {
    const secrets = collectKnownSecrets(input.secrets);
    const unavailable = (error: string): TestExecutionResult => ({
      ok: false,
      executed: false,
      kind: "local",
      status: "unavailable",
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: 0,
      cases: [],
      stdout: "",
      stderr: "",
      error: redactSecrets(error, secrets),
    });

    if (!this.enabled) {
      return unavailable(
        "Local test execution is disabled — set DEEPAGENTS_TEST_EXECUTION=local to opt in",
      );
    }

    const urlCheck = isTargetUrlAllowed(input.targetUrl, this.allowedUrls);
    if (!urlCheck.allowed) {
      return unavailable(urlCheck.reason ?? "Target URL rejected by allowlist");
    }

    let fullSpecPath: string;
    try {
      fullSpecPath = resolveInside(input.runDir, input.specPath);
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err));
    }
    if (!fs.existsSync(fullSpecPath)) {
      return unavailable(`Spec file not found: ${input.specPath}`);
    }

    const phase = input.phase ?? "GREEN";
    const args = this.buildArgs
      ? this.buildArgs({ specFile: fullSpecPath, targetUrl: input.targetUrl, grep: input.grep, phase })
      : [
          "playwright",
          "test",
          fullSpecPath,
          "--reporter=json",
          ...(input.grep ? ["--grep", input.grep] : []),
        ];

    return runProcess(
      "local",
      {
        command: this.command,
        args,
        cwd: path.resolve(input.runDir),
        env: sanitizedChildEnv(input.targetUrl, {
          DEEPAGENTS_TEST_PHASE: phase,
          ...(input.grep ? { DEEPAGENTS_TEST_GREP: input.grep } : {}),
        }),
      },
      {
        phase,
        timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
        maxOutputBytes: input.maxOutputBytes ?? this.defaultMaxOutputBytes,
        signal: input.signal,
        secrets,
        missingBinaryMessage: `Test executable "${this.command}" not found`,
      },
    );
  }
}

export type DockerTestRunnerOptions = {
  dockerBinary?: string;
  image?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
};

export class DockerTestRunner implements TestRunner {
  readonly kind = "docker" as const;
  private readonly dockerBinary: string;
  private readonly image: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxOutputBytes: number;

  constructor(options: DockerTestRunnerOptions = {}) {
    this.dockerBinary = options.dockerBinary ?? process.env.DEEPAGENTS_DOCKER_BIN ?? "docker";
    this.image = options.image ?? process.env.DEEPAGENTS_TEST_DOCKER_IMAGE ?? DEFAULT_DOCKER_IMAGE;
    this.defaultTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultMaxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  }

  async run(input: TestRunInput): Promise<TestExecutionResult> {
    const secrets = collectKnownSecrets(input.secrets);
    const unavailable = (error: string): TestExecutionResult => ({
      ok: false,
      executed: false,
      kind: "docker",
      status: "unavailable",
      total: 0,
      passed: 0,
      failed: 0,
      durationMs: 0,
      cases: [],
      stdout: "",
      stderr: "",
      error: redactSecrets(error, secrets),
    });

    let fullSpecPath: string;
    try {
      fullSpecPath = resolveInside(input.runDir, input.specPath);
    } catch (err) {
      return unavailable(err instanceof Error ? err.message : String(err));
    }
    if (!fs.existsSync(fullSpecPath)) {
      return unavailable(`Spec file not found: ${input.specPath}`);
    }

    const relSpec = path.relative(path.resolve(input.runDir), fullSpecPath).replace(/\\/g, "/");
    const phase = input.phase ?? "GREEN";
    const args = [
      "run",
      "--rm",
      "--network",
      "none",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=256m",
      "--cpus",
      "1",
      "--memory",
      "1g",
      "--pids-limit",
      "128",
      "-v",
      `${path.resolve(input.runDir)}:/work:ro`,
      "-w",
      "/work",
      "-e",
      `BASE_URL=${input.targetUrl}`,
      "-e",
      `DEEPAGENTS_TEST_PHASE=${phase}`,
      this.image,
      "npx",
      "playwright",
      "test",
      relSpec,
      "--reporter=json",
      ...(input.grep ? ["--grep", input.grep] : []),
    ];

    return runProcess(
      "docker",
      {
        command: this.dockerBinary,
        args,
        cwd: path.resolve(input.runDir),
        env: sanitizedChildEnv(input.targetUrl),
      },
      {
        phase,
        timeoutMs: input.timeoutMs ?? this.defaultTimeoutMs,
        maxOutputBytes: input.maxOutputBytes ?? this.defaultMaxOutputBytes,
        signal: input.signal,
        secrets,
        missingBinaryMessage: "docker binary not found — set DEEPAGENTS_TEST_EXECUTION=local or install Docker",
      },
    );
  }
}

export function testRunnerMode(env: Record<string, string | undefined> = process.env): "off" | "local" | "docker" {
  const mode = (env.DEEPAGENTS_TEST_EXECUTION ?? "off").trim().toLowerCase();
  if (mode === "local") return "local";
  if (mode === "docker") return "docker";
  return "off";
}

export function testRunnerStatus(env: Record<string, string | undefined> = process.env): {
  mode: "off" | "local" | "docker";
  available: boolean;
  allowedUrls: string[];
  reason?: string;
} {
  const mode = testRunnerMode(env);
  const allowedUrls = parseAllowedUrls(env.DEEPAGENTS_TEST_ALLOWED_URLS);
  if (mode === "off") {
    return {
      mode,
      available: false,
      allowedUrls,
      reason: "Test execution disabled (set DEEPAGENTS_TEST_EXECUTION=local or docker)",
    };
  }
  if (mode === "local") {
    return {
      mode,
      available: allowedUrls.length > 0,
      allowedUrls,
      ...(allowedUrls.length ? {} : { reason: "DEEPAGENTS_TEST_ALLOWED_URLS is empty" }),
    };
  }
  const dockerPaths = (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(path.delimiter);
  const dockerBin = env.DEEPAGENTS_DOCKER_BIN || "docker";
  const hasDocker = path.isAbsolute(dockerBin)
    ? fs.existsSync(dockerBin)
    : dockerPaths.some((dir) => fs.existsSync(path.join(dir, dockerBin)));
  return {
    mode,
    available: hasDocker,
    allowedUrls,
    ...(hasDocker ? {} : { reason: "docker binary not found — set DEEPAGENTS_TEST_EXECUTION=local or install Docker" }),
  };
}

export function createTestRunner(options?: {
  mode?: "off" | "local" | "docker";
  local?: LocalTestRunnerOptions;
  docker?: DockerTestRunnerOptions;
}): TestRunner {
  const mode = options?.mode ?? testRunnerMode();
  if (mode === "docker") return new DockerTestRunner(options?.docker);
  if (mode === "local") return new LocalTestRunner({ enabled: true, ...options?.local });
  return new LocalTestRunner({ enabled: false, ...options?.local });
}

/* ------------------------------------------------------------------ */
/* Persisted test runs + in-flight registry for API / UI / CLI         */
/* ------------------------------------------------------------------ */

type InFlightTestRun = {
  testRunId: string;
  controller: AbortController;
  promise: Promise<TestRunRecord>;
};

const inFlightTestRuns = new Map<string, InFlightTestRun>();

export function hasInFlightTestRun(runId: string): boolean {
  return inFlightTestRuns.has(runId);
}

export function cancelActiveTestRun(runId: string): boolean {
  const active = inFlightTestRuns.get(runId);
  if (!active) return false;
  active.controller.abort();
  return true;
}

function testsDir(runDir: string): string {
  return path.join(runDir, "tests");
}

function saveTestRunRecord(runDir: string, record: TestRunRecord): void {
  const dir = testsDir(runDir);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${record.testRunId}.json`);
  fs.writeFileSync(target, JSON.stringify(record, null, 2) + "\n", "utf8");
}

export function listTestRuns(runId: string, root: string = runsRoot()): TestRunRecord[] {
  const manager = new RunManager(root);
  const runDir = manager.runDir(runId);
  const dir = testsDir(runDir);
  if (!fs.existsSync(dir)) return [];
  const records: TestRunRecord[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
      records.push(TestRunRecordSchema.parse(raw));
    } catch {
      // ignore non-record json
    }
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

export function getTestRun(runId: string, testRunId: string, root: string = runsRoot()): TestRunRecord | null {
  if (!testRunId || path.basename(testRunId) !== testRunId || testRunId.includes("..")) return null;
  const manager = new RunManager(root);
  const runDir = manager.runDir(runId);
  const file = path.join(testsDir(runDir), `${testRunId}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    return TestRunRecordSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

export function ensureRunSpecFile(runId: string, root: string = runsRoot()): string {
  const manager = new RunManager(root);
  const run = manager.loadRun(runId);
  const runDir = manager.runDir(runId);
  const playbook = buildPlaybook({ run, runDir });
  const written = persistPlaybook(runDir, playbook);
  return path.relative(runDir, written.spec).replace(/\\/g, "/");
}

export function startRunTests(input: {
  runId: string;
  targetUrl?: string;
  specPath?: string;
  grep?: string;
  phase?: "RED" | "GREEN";
  triggeredBy?: string;
  runsRoot?: string;
  runner?: TestRunner;
  secrets?: string[];
}): { testRunId: string; record: TestRunRecord; done: Promise<TestRunRecord> } {
  const root = input.runsRoot ?? runsRoot();
  const manager = new RunManager(root, input.secrets ?? []);
  const run = manager.loadRun(input.runId);
  const runDir = manager.runDir(input.runId);

  if (inFlightTestRuns.has(input.runId)) {
    throw Object.assign(new Error(`A test run is already in flight for run ${input.runId}`), { code: "CONFLICT" });
  }

  const runner = input.runner ?? createTestRunner();
  const specPath = input.specPath ?? ensureRunSpecFile(input.runId, root);
  const targetUrl = input.targetUrl ?? process.env.BASE_URL ?? "http://127.0.0.1:3000";
  const testRunId = `tr-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
  const controller = new AbortController();

  const initial: TestRunRecord = TestRunRecordSchema.parse({
    testRunId,
    runId: run.runId,
    kind: runner.kind,
    status: "running",
    executed: false,
    targetUrl,
    specPath,
    ...(input.grep ? { grep: input.grep } : {}),
    ...(input.phase ? { phase: input.phase } : {}),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: 0,
    total: 0,
    passed: 0,
    failed: 0,
    cases: [],
    stdout: "",
    stderr: "",
    triggeredBy: input.triggeredBy ?? "operator",
  });
  saveTestRunRecord(runDir, initial);
  manager.appendTrace(input.runId, {
    event: "test_run_started",
    testRunId,
    kind: runner.kind,
    targetUrl,
    specPath,
    grep: input.grep ?? null,
    triggeredBy: initial.triggeredBy,
  });

  const done = (async () => {
    try {
      const execResult = await runner.run({
        runId: input.runId,
        runDir,
        specPath,
        targetUrl,
        grep: input.grep,
        phase: input.phase,
        signal: controller.signal,
        secrets: input.secrets,
      });
      const completed: TestRunRecord = TestRunRecordSchema.parse({
        ...initial,
        status: execResult.status,
        executed: execResult.executed,
        finishedAt: new Date().toISOString(),
        durationMs: execResult.durationMs,
        total: execResult.total,
        passed: execResult.passed,
        failed: execResult.failed,
        cases: execResult.cases,
        stdout: execResult.stdout,
        stderr: execResult.stderr,
        ...(execResult.error ? { error: execResult.error } : {}),
      });
      saveTestRunRecord(runDir, completed);
      manager.appendTrace(input.runId, {
        event: "test_run_finished",
        testRunId,
        status: completed.status,
        executed: completed.executed,
        total: completed.total,
        passed: completed.passed,
        failed: completed.failed,
        durationMs: completed.durationMs,
        ...(completed.error ? { error: completed.error } : {}),
      });
      return completed;
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err), collectKnownSecrets(input.secrets));
      const errored: TestRunRecord = TestRunRecordSchema.parse({
        ...initial,
        status: "error",
        executed: false,
        finishedAt: new Date().toISOString(),
        error: message,
      });
      saveTestRunRecord(runDir, errored);
      return errored;
    } finally {
      inFlightTestRuns.delete(input.runId);
    }
  })();

  inFlightTestRuns.set(input.runId, { testRunId, controller, promise: done });
  return { testRunId, record: initial, done };
}
