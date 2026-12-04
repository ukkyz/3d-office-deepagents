import { handle, json } from "../../../lib/server/http";
import { DELIVERY_WORKFLOW, INTEGRATION_ROADMAP } from "../../../lib/server/workflow";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => json({ ok: true, delivery: DELIVERY_WORKFLOW, roadmap: INTEGRATION_ROADMAP }));
}
