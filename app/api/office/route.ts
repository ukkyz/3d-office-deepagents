import { handle, json } from "../../../lib/server/http";
import { ensureOffice } from "../../../lib/server/app";
import { openDb } from "../../../lib/server/db/client";
import { readOfficeConfig, writeOfficeConfig } from "../../../lib/server/db/repository";
import { guardOperator } from "../../../lib/server/guard";
import { mergeOfficeConfig, OfficeConfigError, parseOfficeConfig } from "../../../lib/server/office/config";
import { applyOffice } from "../../../lib/server/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    await ensureOffice();
    const saved = await readOfficeConfig(await openDb());
    return json({ ok: true, source: saved ? "db" : "default", config: mergeOfficeConfig(saved) });
  });
}

export async function PUT(request: Request) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "office-put" });
    if (!auth.ok) return auth.response;

    const body = await request.json().catch(() => undefined);
    if (body === undefined) return json({ ok: false, error: "expected a JSON body" }, 400);
    try {
      const config = parseOfficeConfig(body.config ?? body);
      await writeOfficeConfig(await openDb(), config);
      applyOffice(config);
      return json({ ok: true, config });
    } catch (err) {
      if (err instanceof OfficeConfigError) return json({ ok: false, error: err.message }, 400);
      throw err;
    }
  });
}
