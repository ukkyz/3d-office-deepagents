import { handle, json } from "../../../../../lib/server/http";
import { guardOperator, guardViewer } from "../../../../../lib/server/guard";
import { StartTestRunRequestSchema } from "../../../../../lib/server/agents/schemas";
import { isValidRunId } from "../../../../../lib/server/agents/runs";
import { listRunTestsService, startRunTestsService } from "../../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    if (!isValidRunId(id)) return json({ ok: false, error: "invalid run id" }, 400);

    const testRuns = listRunTestsService(id);
    if (!testRuns) return json({ ok: false, error: `no run ${id}` }, 404);
    return json({ ok: true, runId: id, testRuns });
  });
}

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "run-tests" });
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    if (!isValidRunId(id)) return json({ ok: false, error: "invalid run id" }, 400);

    const body = await request.json().catch(() => ({}));
    const parsed = StartTestRunRequestSchema.safeParse(body);
    if (!parsed.success) {
      return json(
        {
          ok: false,
          error: `invalid test run request — ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        },
        400,
      );
    }

    try {
      const started = startRunTestsService({
        runId: id,
        specPath: parsed.data.specPath,
        grep: parsed.data.grep,
        targetUrl: parsed.data.targetUrl,
        phase: parsed.data.phase,
        triggeredBy: auth.session.user,
      });
      if (!started) return json({ ok: false, error: `no run ${id}` }, 404);
      void started.done.catch(() => {});
      return json(
        {
          ok: true,
          runId: id,
          testRunId: started.testRunId,
          status: started.record.status,
          record: started.record,
        },
        202,
      );
    } catch (err) {
      if ((err as { code?: string })?.code === "CONFLICT") {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 409);
      }
      throw err;
    }
  });
}
