import { handle, json } from "../../../../../lib/server/http";
import { guardOperator } from "../../../../../lib/server/guard";
import { CancelRunRequestSchema } from "../../../../../lib/server/agents/schemas";
import { isValidRunId } from "../../../../../lib/server/agents/runs";
import { cancelRunService } from "../../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "run-cancel" });
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    if (!isValidRunId(id)) return json({ ok: false, error: "invalid run id" }, 400);

    const body = await request.json().catch(() => ({}));
    const parsed = CancelRunRequestSchema.safeParse(body);
    if (!parsed.success) {
      return json(
        {
          ok: false,
          error: `invalid cancel request — ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        },
        400,
      );
    }

    const result = cancelRunService({
      runId: id,
      actor: auth.session.user,
      reason: parsed.data.reason,
    });
    if (!result) return json({ ok: false, error: `no run ${id}` }, 404);

    return json({
      ok: true,
      run: result.run,
      alreadyTerminal: result.alreadyTerminal,
    });
  });
}
