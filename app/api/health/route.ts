import fs from "node:fs";
import path from "node:path";
import { handle, json } from "../../../lib/server/http";
import { configView, pkgVersion } from "../../../lib/server/app";
import { runsRoot } from "../../../lib/server/agents/runs";
import { testRunnerStatus } from "../../../lib/server/agents/test-runner";
import { dbStatus } from "../../../lib/server/db/client";
import { globalCircuitBreakers } from "../../../lib/server/llm/resilience";
import { langsmithStatus } from "../../../lib/server/observability";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function runsStoreStatus(): { ok: boolean; root: string; writable: boolean; error?: string } {
  const root = runsRoot();
  const probeFile = path.join(root, `.health-probe-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(probeFile, "ok", "utf8");
    fs.unlinkSync(probeFile);
    return { ok: true, root, writable: true };
  } catch (err) {
    return {
      ok: false,
      root,
      writable: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function GET() {
  return handle(async () => {
    let dbOk = true;
    let db: Record<string, unknown>;
    try {
      await configView();
      const status = await dbStatus();
      dbOk = status.migrated;
      db = { ok: status.migrated, ...status };
    } catch (err) {
      dbOk = false;
      db = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const runStore = runsStoreStatus();
    const runner = testRunnerStatus();
    const breakers = globalCircuitBreakers.snapshot();
    const langsmith = langsmithStatus();
    const ready = dbOk && runStore.ok;

    return json(
      {
        ok: ready,
        name: "3d-office-deepagents",
        deepagents: pkgVersion("deepagents"),
        langchain: pkgVersion("langchain"),
        node: process.version,
        uptimeSec: Math.round(process.uptime()),
        phase: 7,
        db,
        runStore,
        testRunner: runner,
        circuitBreakers: breakers,
        langsmith,
      },
      ready ? 200 : 503,
    );
  });
}
