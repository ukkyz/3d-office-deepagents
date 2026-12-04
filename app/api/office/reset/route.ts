import { handle, json } from "../../../../lib/server/http";
import { openDb } from "../../../../lib/server/db/client";
import { clearOfficeConfig } from "../../../../lib/server/db/repository";
import { defaultOfficeConfig } from "../../../../lib/server/office/config";
import { applyOffice } from "../../../../lib/server/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST() {
  return handle(async () => {
    await clearOfficeConfig(await openDb());
    const config = defaultOfficeConfig();
    applyOffice(config);
    return json({ ok: true, config });
  });
}
