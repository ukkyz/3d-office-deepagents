import { z } from "zod";
import {
  authenticateCredentials,
  buildSessionCookieHeader,
  createSessionToken,
} from "../../../../lib/server/auth";
import { handle, json } from "../../../../lib/server/http";
import { structuredLog } from "../../../../lib/server/observability";
import { requireRateLimit } from "../../../../lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LoginSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});

export async function POST(request: Request) {
  return handle(async () => {
    const limited = requireRateLimit(request, {
      scope: "auth-login",
      sessionLimit: 15,
      globalLimit: 60,
    });
    if (limited) return limited;

    const body = await request.json().catch(() => ({}));
    const parsed = LoginSchema.safeParse(body);
    if (!parsed.success) {
      return json({ ok: false, error: "Username and password are required" }, 400);
    }

    const result = authenticateCredentials(parsed.data.username, parsed.data.password);
    if (!result.ok) {
      structuredLog("warn", "auth_login_failed", { username: parsed.data.username });
      return json({ ok: false, error: result.error }, 401);
    }

    const token = createSessionToken({ user: result.user, role: result.role });
    const cookie = buildSessionCookieHeader(token, { request });
    structuredLog("info", "auth_login_succeeded", { user: result.user, role: result.role });

    return new Response(
      JSON.stringify({ ok: true, user: result.user, role: result.role }),
      {
        status: 200,
        headers: {
          "content-type": "application/json",
          "set-cookie": cookie,
          "cache-control": "no-store",
        },
      },
    );
  });
}
