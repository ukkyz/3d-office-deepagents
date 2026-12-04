import { clearSessionCookieHeader } from "../../../../lib/server/auth";
import { handle } from "../../../../lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handle(async () => {
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "set-cookie": clearSessionCookieHeader({ request }),
        "cache-control": "no-store",
      },
    });
  });
}
