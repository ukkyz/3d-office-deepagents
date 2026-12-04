import { handle, json } from "../../../lib/server/http";
import { configView, pkgVersion } from "../../../lib/server/app";
import { dbStatus } from "../../../lib/server/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return handle(async () => {
    await configView();
    return json({
      ok: true,
      name: "3d-office-deepagents",
      deepagents: pkgVersion("deepagents"),
      langchain: pkgVersion("langchain"),
      node: process.version,
      uptimeSec: Math.round(process.uptime()),
      phase: 1,
      db: await dbStatus(),
    });
  });
}
