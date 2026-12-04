import { authConfigured, resolveSessionFromRequest } from "../../../../lib/server/auth";
import { handle, json } from "../../../../lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const session = resolveSessionFromRequest(request);
    return json({
      ok: true,
      authenticated: Boolean(session),
      authConfigured: authConfigured(),
      session: session ? { user: session.user, role: session.role, exp: session.exp } : null,
    });
  });
}
