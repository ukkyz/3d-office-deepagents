import { requireAuth, type AuthRole, type SessionIdentity } from "./auth";
import { requireRateLimit } from "./rate-limit";

export function guardViewer(
  request: Request,
): { ok: true; session: SessionIdentity } | { ok: false; response: Response } {
  return requireAuth(request, "viewer");
}

export function guardOperator(
  request: Request,
  options: { rateLimitKey?: string } = {},
): { ok: true; session: SessionIdentity } | { ok: false; response: Response } {
  const auth = requireAuth(request, "operator");
  if (!auth.ok) return auth;
  if (options.rateLimitKey) {
    const limited = requireRateLimit(request, {
      scope: options.rateLimitKey,
      sessionUser: auth.session.user,
    });
    if (limited) return { ok: false, response: limited };
  }
  return auth;
}

export function guardRole(
  request: Request,
  role: AuthRole,
  options: { rateLimitKey?: string } = {},
): { ok: true; session: SessionIdentity } | { ok: false; response: Response } {
  const auth = requireAuth(request, role);
  if (!auth.ok) return auth;
  if (options.rateLimitKey) {
    const limited = requireRateLimit(request, {
      scope: options.rateLimitKey,
      sessionUser: auth.session.user,
    });
    if (limited) return { ok: false, response: limited };
  }
  return auth;
}
