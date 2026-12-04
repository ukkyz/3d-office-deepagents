import { handle, json } from "../../../../lib/server/http";
import { guardViewer } from "../../../../lib/server/guard";
import { getRunDetail } from "../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    // Route handlers must not echo arbitrary paths back.
    if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
      return json({ ok: false, error: "invalid run id" }, 400);
    }
    const detail = getRunDetail(id);
    if (!detail) return json({ ok: false, error: `no run ${id}` }, 404);
    return json({
      ok: true,
      run: detail.run,
      manifest: detail.manifest,
      artifacts: detail.artifacts,
      trace: detail.trace,
      awaitingGateId: detail.awaitingGateId,
      gateDiagnostics: detail.gateDiagnostics,
      testRuns: detail.testRuns,
    });
  });
}
