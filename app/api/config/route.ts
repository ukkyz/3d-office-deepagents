import { handle, json } from "../../../lib/server/http";
import { configView, ensureOffice } from "../../../lib/server/app";
import { saveConfig } from "../../../lib/server/config/store";
import { displayDatabaseUrl } from "../../../lib/server/db/client";
import { guardOperator, guardViewer } from "../../../lib/server/guard";
import { COMPATIBLE_PRESETS, PROVIDERS } from "../../../lib/server/llm/providers";
import { allAgentStatuses, anyConfigured } from "../../../lib/server/llm/registry";
import { parseEndpointPolicy } from "../../../lib/server/llm/url-policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const url = new URL(request.url);
    if (url.searchParams.get("format") === "json") {
      const auth = guardViewer(request);
      if (!auth.ok) return auth.response;
      const { loaded } = await configView();
      return json(loaded.config);
    }

    const { loaded, agents, configured, probes } = await configView();
    const policy = parseEndpointPolicy();
    return json({
      ok: true,
      source: loaded.source,
      storage: "sqlite",
      storageUrl: displayDatabaseUrl(),
      path: loaded.path,
      warnings: loaded.warnings,
      providers: PROVIDERS,
      presets: COMPATIBLE_PRESETS,
      endpointPolicy: {
        allowLocal: policy.allowLocal,
        allowPrivate: policy.allowPrivate,
        allowedHostCount: policy.allowedHosts.size,
        timeoutMs: policy.timeoutMs,
        maxResponseBytes: policy.maxResponseBytes,
      },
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
    const actor = auth.session.user && auth.session.user !== "test-operator" ? auth.session.user : "operator";
    const config = await saveConfig(body, undefined, { actor });
    const agents = allAgentStatuses(config);
    return json({ ok: true, config, agents, configured: anyConfigured(agents) });
  });
}
