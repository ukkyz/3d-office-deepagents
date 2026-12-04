import { executeAgentRun } from "./runner";

function printHelp(): void {
  console.log(
    [
      'Usage: npm run agent -- "<request title>" [options]',
      "",
      "Options:",
      "  --type <new-app|enhancement|bugfix>   Request type (default: new-app)",
      "  --iterations <n>                      Number of iterations (default: 1)",
      "  --run-id <id>                         Explicit run ID",
      "  --dry-run                             Inspect agent graph & bindings without calling LLMs",
      "  --json                                Output JSON result",
      "  -h, --help                            Show this help message",
    ].join("\n"),
  );
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  let title = "";
  let requestType: "new-app" | "enhancement" | "bugfix" = "new-app";
  let iterations = 1;
  let runId: string | undefined;
  let dryRun = false;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--type" && args[i + 1]) {
      const val = args[++i];
      if (val !== "new-app" && val !== "enhancement" && val !== "bugfix") {
        throw new Error(`Invalid --type "${val}". Expected new-app, enhancement, or bugfix.`);
      }
      requestType = val;
    } else if (arg === "--iterations" && args[i + 1]) {
      const n = Number(args[++i]);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(`Invalid --iterations "${args[i]}". Expected positive integer.`);
      }
      iterations = n;
    } else if (arg === "--run-id" && args[i + 1]) {
      runId = args[++i];
    } else if (!arg.startsWith("-") && !title) {
      title = arg;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return { title, requestType, iterations, runId, dryRun, json, help };
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    printHelp();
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
  });

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Run ${result.run.runId} [${result.run.status}]`);
    console.log(`Directory: ${result.dir}`);
    if (result.run.summary) console.log(`Summary: ${result.run.summary}`);
    if (result.run.artifacts.length) {
      console.log(`Artifacts: ${result.run.artifacts.join(", ")}`);
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
