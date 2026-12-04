import { handle, json } from "../../../../../../lib/server/http";
import { guardViewer } from "../../../../../../lib/server/guard";
import { isValidRunId } from "../../../../../../lib/server/agents/runs";
import { getRunTestService } from "../../../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string; testRunId: string }> },
) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const { id, testRunId } = await context.params;
    if (!isValidRunId(id)) return json({ ok: false, error: "invalid run id" }, 400);
    if (!testRunId || testRunId.includes("..") || testRunId.includes("/") || testRunId.includes("\\")) {
      return json({ ok: false, error: "invalid testRunId" }, 400);
    }

    const record = getRunTestService(id, testRunId);
    if (!record) return json({ ok: false, error: `no test run ${testRunId} for ${id}` }, 404);
    return json({ ok: true, runId: id, testRunId, record });
  });
}
