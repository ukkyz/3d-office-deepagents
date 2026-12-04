import { handle, json } from "../../../lib/server/http";
import { openDb } from "../../../lib/server/db/client";
import { clearTraces, listTraces } from "../../../lib/server/db/repository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const limit = Number(new URL(request.url).searchParams.get("limit") ?? 100);
    const traces = await listTraces(await openDb(), Number.isFinite(limit) ? limit : 100);
    return json({ ok: true, count: traces.length, traces });
  });
}

export async function DELETE() {
  return handle(async () => {
    await clearTraces(await openDb());
    return json({ ok: true });
  });
}
