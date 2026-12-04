import { handle, json } from "../../../../lib/server/http";
import { openDb } from "../../../../lib/server/db/client";
import { getTrace } from "../../../../lib/server/db/repository";
import { guardViewer } from "../../../../lib/server/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;
    const id = Number((await context.params).id);
    if (!Number.isInteger(id)) return json({ ok: false, error: "invalid trace id" }, 400);
    const trace = await getTrace(await openDb(), id);
    if (!trace) return json({ ok: false, error: `no trace ${id}` }, 404);
    return json({ ok: true, trace });
  });
}
