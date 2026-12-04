import { handle, json } from "../../../lib/server/http";
import { ensureOffice } from "../../../lib/server/app";
import { buildAgentContext } from "../../../lib/server/context";
import { guardViewer } from "../../../lib/server/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;
    await ensureOffice();
    const agentId = new URL(request.url).searchParams.get("agentId") ?? "aria";
    const context = await buildAgentContext(agentId);
    if (!context) return json({ ok: false, error: `unknown agent "${agentId}"` }, 404);
    return json({ ok: true, context });
  });
}
