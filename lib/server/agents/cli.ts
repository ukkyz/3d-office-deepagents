// Operator CLI for real delivery runs.
//
//   npm run agent -- "<request title>" [--type …] [--iterations n] [--auto-approve] [--json]
//   npm run agent -- list [--status awaiting_approval] [--json]
//   npm run agent -- status <runId> [--json]
//   npm run agent -- approve <runId> <gateId> [--note "…"] [--reviewer "…"]
//   npm run agent -- reject  <runId> <gateId> [--note "…"] [--reviewer "…"]
//   npm run agent -- bundle  <runId> [--out dir]
//
// Gates work headlessly (`--auto-approve`, decisions recorded as the
// `auto-approve` reviewer) and interactively (approve/reject per gate).
import fs from "node:fs";
import path from "node:path";
import { executeAgentRun, hasLiveSession, resumeRun, type RunResult } from "./runner";
import { RunManager, runsRoot } from "./runs";
import { buildPlaybook, gateLine, persistPlaybook } from "./playbook";
import { cancelRunService, listRunEntries, startRunTestsService } from "./service";

function printHelp(): void {
  console.log(
    [
      'Usage: npm run agent -- "<request title>" [options]',
      "       npm run agent -- <command> [args] [options]",
      "",
      "Commands:",
      "  list                                    List runs and their gate status",
      "  status <runId>                          Show one run, its gates and artifacts",
      "  approve <runId> <gateId>                Approve a gate and resume the run",
      "  reject <runId> <gateId>                 Reject a gate (rework or fail the run)",
      "  tests <runId> [--grep <tag>]            Execute Playwright tests for a run",
      "  cancel <runId>                          Cancel an active or paused run",
      "  bundle <runId> [--out <dir>]            Write PLAYBOOK.md + ZIP bundle",
      "",
      "Options:",
      "  --type <new-app|enhancement|bugfix>     Request type (default: new-app)",
      "  --iterations <n>                        Number of iterations (default: 1)",
      "  --run-id <id>                           Explicit run ID",
      "  --auto-approve                          Approve every gate automatically",
      "  --max-gate-attempts <n>                 Reviews per gate before failing (default: 3)",
      "  --note <text>                           Decision note (approve/reject/cancel)",
      "  --reviewer <name>                       Reviewer recorded on the gate",
      "  --grep <pattern>                        Playwright test grep filter (tests)",
      "  --spec <path>                           Spec path relative to run dir (tests)",
      "  --url <baseUrl>                         Target base URL for test execution",
      "  --runs-dir <dir>                        Run store (default: DEEPAGENTS_RUNS_DIR or ./runs)",
      "  --dry-run                               Inspect agent graph & bindings without calling LLMs",
      "  --json                                  Output JSON result",
      "  -h, --help                              Show this help message",
    ].join("\n"),
  );
}

type Parsed = {
  command: string | null;
  positionals: string[];
  title: string;
  requestType: "new-app" | "enhancement" | "bugfix";
  iterations: number;
  runId?: string;
  dryRun: boolean;
  autoApprove: boolean;
  maxGateAttempts: number;
  note?: string;
  reviewer?: string;
  grep?: string;
  specs: string[];
  url?: string;
  runsDir?: string;
  outDir?: string;
  json: boolean;
  help: boolean;
};

const COMMANDS = new Set(["list", "status", "approve", "reject", "tests", "cancel", "bundle"]);

function parseArgs(argv: string[]): Parsed {
  const args = argv.slice(2);
  const out: Parsed = {
    command: null,
    positionals: [],
    title: "",
    requestType: "new-app",
    iterations: 1,
    dryRun: false,
    autoApprove: false,
    maxGateAttempts: 3,
    specs: [],
    json: false,
    help: false,
  };

  // First non-flag token may be a command.
  let index = 0;
  if (args[0] && !args[0].startsWith("-") && COMMANDS.has(args[0])) {
    out.command = args[0];
    index = 1;
  }

  for (; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--dry-run") out.dryRun = true;
    else if (arg === "--auto-approve") out.autoApprove = true;
    else if (arg === "--json") out.json = true;
    else if (arg === "--type" && args[index + 1]) {
      const val = args[++index];
      if (val !== "new-app" && val !== "enhancement" && val !== "bugfix") {
        throw new Error(`Invalid --type "${val}". Expected new-app, enhancement, or bugfix.`);
      }
      out.requestType = val;
    } else if (arg === "--iterations" && args[index + 1]) {
      const n = Number(args[++index]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --iterations "${args[index]}". Expected positive integer.`);
      out.iterations = n;
    } else if (arg === "--max-gate-attempts" && args[index + 1]) {
      const n = Number(args[++index]);
      if (!Number.isInteger(n) || n < 1) throw new Error(`Invalid --max-gate-attempts "${args[index]}".`);
      out.maxGateAttempts = n;
    } else if (arg === "--run-id" && args[index + 1]) out.runId = args[++index];
    else if (arg === "--note" && args[index + 1]) out.note = args[++index];
    else if (arg === "--reviewer" && args[index + 1]) out.reviewer = args[++index];
    else if (arg === "--grep" && args[index + 1]) out.grep = args[++index];
    else if (arg === "--spec" && args[index + 1]) out.specs.push(args[++index]);
    else if (arg === "--url" && args[index + 1]) out.url = args[++index];
    else if (arg === "--runs-dir" && args[index + 1]) out.runsDir = args[++index];
    else if (arg === "--out" && args[index + 1]) out.outDir = args[++index];
    else if (!arg.startsWith("-")) out.positionals.push(arg);
    else throw new Error(`Unknown or incomplete argument: ${arg}`);
  }

  if (out.command) {
    // positionals after the command keep their order; the first is the runId.
  } else if (out.positionals.length) {
    out.title = out.positionals[0];
    if (out.positionals.length > 1) throw new Error(`Unexpected argument "${out.positionals[1]}"`);
  }
  if (out.runsDir) process.env.DEEPAGENTS_RUNS_DIR = path.resolve(out.runsDir);
  return out;
}

function printRun(result: RunResult): void {
  const run = result.run;
  console.log(`Run ${run.runId} [${run.status}]`);
  console.log(`Directory: ${result.dir}`);
  console.log(`Gates: ${gateLine(run)}`);
  if (result.awaitingGate) {
    console.log(`Awaiting approval: ${result.awaitingGate.gateId} — ${result.awaitingGate.gateName} (attempt ${result.awaitingGate.attempt})`);
    console.log(`  npm run agent -- approve ${run.runId} ${result.awaitingGate.gateId}`);
    console.log(`  npm run agent -- reject  ${run.runId} ${result.awaitingGate.gateId} --note "why"`);
  }
  if (run.summary) console.log(`Summary: ${run.summary}`);
  if (run.artifacts.length) console.log(`Artifacts: ${run.artifacts.join(", ")}`);
  if (run.error) console.log(`Error: ${run.error}`);
}

function printBundles(runId: string, outDir?: string): void {
  const manager = new RunManager(runsRoot());
  const run = manager.loadRun(runId);
  const dir = manager.runDir(runId);
  const playbook = buildPlaybook({ run, runDir: dir });
  const written = persistPlaybook(dir, playbook);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "PLAYBOOK.md"), playbook.playbook, "utf8");
    fs.writeFileSync(path.join(outDir, playbook.zipName), Buffer.from(playbook.zip));
    console.log(`Wrote ${path.join(outDir, "PLAYBOOK.md")}`);
    console.log(`Wrote ${path.join(outDir, playbook.zipName)}`);
    return;
  }
  console.log(`Playbook: ${written.playbook}`);
  console.log(`Feature:  ${written.feature}`);
  console.log(`Spec:     ${written.spec}`);
  console.log(`Bundle:   ${written.zip}`);
  for (const warning of playbook.warnings) console.log(`Warning: ${warning}`);
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);
  if (opts.help) return printHelp();

  if (opts.command === "list") {
    const status = opts.positionals[0];
    const { runs, counts } = listRunEntries();
    const filtered = status ? runs.filter((run) => run.status === status) : runs;
    if (opts.json) {
      console.log(JSON.stringify({ runs: filtered, counts }, null, 2));
      return;
    }
    if (!filtered.length) {
      console.log("No runs found.");
      return;
    }
    for (const run of filtered) {
      const gates = run.gates.map((g) => `${g.id}:${g.status}`).join(" ");
      console.log(`${run.runId}  [${run.status}]  ${run.title}`);
      console.log(`  gates: ${gates}${run.awaitingGateId ? `  (awaiting ${run.awaitingGateId})` : ""}`);
    }
    return;
  }

  if (opts.command === "status") {
    const runId = opts.positionals[0];
    if (!runId) throw new Error("status needs a runId");
    const manager = new RunManager(runsRoot());
    const run = manager.loadRun(runId);
    if (opts.json) {
      console.log(JSON.stringify({ run, dir: manager.runDir(runId) }, null, 2));
      return;
    }
    console.log(`${run.runId} [${run.status}] ${run.title}`);
    console.log(`Gates: ${gateLine(run)}`);
    console.log(`Artifacts (${run.artifacts.length}): ${run.artifacts.join(", ") || "none"}`);
    if (run.currentGateId) console.log(`Awaiting approval: ${run.currentGateId}`);
    if (run.summary) console.log(`Summary: ${run.summary}`);
    if (run.error) console.log(`Error: ${run.error}`);
    return;
  }

  if (opts.command === "approve" || opts.command === "reject") {
    const [runId, gateId] = opts.positionals;
    if (!runId) throw new Error(`${opts.command} needs a runId`);
    const result = await resumeRun({
      runId,
      gateId: gateId ?? undefined,
      decision: opts.command === "approve" ? "approve" : "reject",
      note: opts.note,
      reviewer: opts.reviewer ?? (hasLiveSession(runId) ? "cli" : "cli"),
      runsRoot: runsRoot(),
    });
    if (opts.json) {
      console.log(JSON.stringify({ run: result.run, awaitingGate: result.awaitingGate ?? null }, null, 2));
    } else {
      printRun(result);
    }
    return;
  }

  if (opts.command === "bundle") {
    const runId = opts.positionals[0];
    if (!runId) throw new Error("bundle needs a runId");
    printBundles(runId, opts.outDir);
    return;
  }

  if (opts.command === "tests") {
    const runId = opts.positionals[0];
    if (!runId) throw new Error("tests needs a runId");
    const started = startRunTestsService({
      runId,
      specPath: opts.specs[0],
      grep: opts.grep,
      targetUrl: opts.url,
      triggeredBy: "cli",
      root: runsRoot(),
    });
    if (!started) throw new Error(`Run "${runId}" not found`);
    const result = await started.done;
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(
      `Test run ${result.testRunId} [${result.status}] (${result.kind}): ` +
        `${result.passed} passed, ${result.failed} failed, ${result.total} total (executed=${result.executed})`,
    );
    if (result.error) console.log(`Error: ${result.error}`);
    for (const c of result.cases) {
      console.log(
        `  - ${c.testId} [${c.phase}:${c.passed ? "PASS" : "FAIL"}] ${c.title} (${c.durationMs}ms)${c.message ? ` — ${c.message}` : ""}`,
      );
    }
    return;
  }

  if (opts.command === "cancel") {
    const runId = opts.positionals[0];
    if (!runId) throw new Error("cancel needs a runId");
    const result = cancelRunService({
      runId,
      actor: opts.reviewer ?? "cli",
      reason: opts.note,
      root: runsRoot(),
    });
    if (!result) throw new Error(`Run "${runId}" not found`);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(
      result.alreadyTerminal
        ? `Run ${result.run.runId} already in terminal state [${result.run.status}].`
        : `Run ${result.run.runId} cancelled [${result.run.status}]: ${result.run.error ?? ""}`,
    );
    return;
  }

  if (!opts.title) {
    printHelp();
    process.exitCode = 1;
    return;
  }

  const result = await executeAgentRun({
    title: opts.title,
    requestType: opts.requestType,
    iterations: opts.iterations,
    runId: opts.runId,
    dryRun: opts.dryRun,
    autoApprove: opts.autoApprove,
    maxGateAttempts: opts.maxGateAttempts,
  });

  if (opts.json) {
    console.log(JSON.stringify({ run: result.run, dir: result.dir, awaitingGate: result.awaitingGate ?? null, artifacts: result.artifacts ?? [] }, null, 2));
  } else {
    printRun(result);
  }

  // Auto-approve: the run must not need an operator, so print the bundle paths.
  if (opts.autoApprove && result.run.status === "completed") {
    printBundles(result.run.runId, opts.outDir);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
