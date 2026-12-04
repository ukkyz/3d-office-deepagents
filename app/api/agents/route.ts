import { handle, json } from "../../../lib/server/http";
import { configView, tree } from "../../../lib/server/app";
import { AGENTS } from "../../../lib/server/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    const { agents, configured } = await configView();
    return json({ ok: true, count: AGENTS.length, configured, agents, tree: tree(agents) });
  });
}
