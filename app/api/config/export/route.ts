import { handle, json } from "../../../../lib/server/http";
import { loadConfig } from "../../../../lib/server/config/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => json((await loadConfig()).config));
}
