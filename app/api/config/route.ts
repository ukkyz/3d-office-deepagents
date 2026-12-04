import { handle, json } from "../../../lib/server/http";
import { configView, ensureOffice } from "../../../lib/server/app";
import { saveConfig } from "../../../lib/server/config/store";
import { displayDatabaseUrl } from "../../../lib/server/db/client";
import { guardOperator } from "../../../lib/server/guard";
import { PROVIDERS } from "../../../lib/server/llm/providers";
import { allAgentStatuses, anyConfigured } from "../../../lib/server/llm/registry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const { loaded, agents, configured, probes } = await configView();
    if (new URL(request.url).searchParams.get("format") === "json") return json(loaded.config);
    return json({
      ok: true,
      source: loaded.source,
      storage: "sqlite",
      storageUrl: displayDatabaseUrl(),
      path: loaded.path,
      warnings: loaded.warnings,
      providers: PROVIDERS,
      config: loaded.config,
      agents,
      configured,
      probes,
      liveRuns: true,
    });
  });
}

export async function PUT(request: Request) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "config-put" });
    if (!auth.ok) return auth.response;

    const body = await request.json().catch(() => undefined);
    if (body === undefined) return json({ ok: false, error: "expected a JSON body" }, 400);
    await ensureOffice();
    const config = await saveConfig(body);
    const agents = allAgentStatuses(config);
    return json({ ok: true, config, agents, configured: anyConfigured(agents) });
  });
}
