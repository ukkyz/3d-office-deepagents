import { handle, json } from "../../../../lib/server/http";
import { loadConfig } from "../../../../lib/server/config/store";
import { guardViewer } from "../../../../lib/server/guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;
    return json((await loadConfig()).config);
  });
}
