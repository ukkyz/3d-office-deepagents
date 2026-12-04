import { handle, json } from "../../../../lib/server/http";
import { openDb } from "../../../../lib/server/db/client";
import { clearOfficeConfig } from "../../../../lib/server/db/repository";
import { guardOperator } from "../../../../lib/server/guard";
import { defaultOfficeConfig } from "../../../../lib/server/office/config";
import { applyOffice } from "../../../../lib/server/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "office-reset" });
    if (!auth.ok) return auth.response;
    await clearOfficeConfig(await openDb());
    const config = defaultOfficeConfig();
    applyOffice(config);
    return json({ ok: true, config });
  });
}
