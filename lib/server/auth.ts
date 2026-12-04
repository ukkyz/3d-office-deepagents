// Phase 7: server-side authentication & role-based authorization.
//
// - Signed httpOnly session cookies (`da_session`), SameSite=Lax, Secure in production.
// - Credentials come from env only:
//     DEEPAGENTS_ADMIN_USER / DEEPAGENTS_ADMIN_PASSWORD_HASH   -> role "operator"
//     DEEPAGENTS_VIEWER_USER / DEEPAGENTS_VIEWER_PASSWORD_HASH -> role "viewer"
// - Password hashes use Node's `scrypt`: `scrypt$<saltHex>$<hashHex>`.
// - Zero default bypass in production paths.
import crypto from "node:crypto";

export type AuthRole = "viewer" | "operator";

export type SessionIdentity = {
  user: string;
  role: AuthRole;
  iat: number;
  exp: number;
};

export const SESSION_COOKIE_NAME = "da_session";
const DEFAULT_SESSION_TTL_SEC = 8 * 60 * 60;

// Ephemeral per-process fallback when DEEPAGENTS_SESSION_SECRET is unset
// (suitable for local single-process dev; production should set an explicit secret).
let ephemeralSecret: string | null = null;

export function getSessionSecret(env: Record<string, string | undefined> = process.env): string {
  const configured = env.DEEPAGENTS_SESSION_SECRET?.trim();
  if (configured) return configured;
  if (!ephemeralSecret) {
    ephemeralSecret = crypto.randomBytes(32).toString("hex");
  }
  return ephemeralSecret;
}

export function hashPassword(password: string, saltHex = crypto.randomBytes(16).toString("hex")): string {
  const derived = crypto.scryptSync(password, saltHex, 64).toString("hex");
  return `scrypt$${saltHex}$${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  if (!storedHash || !password) return false;
  const parts = storedHash.trim().split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, saltHex, hashHex] = parts;
  if (!saltHex || !hashHex) return false;
  let expected: Buffer;
  try {
    expected = Buffer.from(hashHex, "hex");
  } catch {
    return false;
  }
  if (expected.length === 0) return false;
  const actual = crypto.scryptSync(password, saltHex, expected.length);
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

export function createSessionToken(
  identity: { user: string; role: AuthRole },
  options: { ttlSec?: number; env?: Record<string, string | undefined>; nowMs?: number } = {},
): string {
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const ttl = options.ttlSec ?? DEFAULT_SESSION_TTL_SEC;
  const payload: SessionIdentity = {
    user: identity.user,
    role: identity.role,
    iat: nowSec,
    exp: nowSec + ttl,
  };
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = crypto
    .createHmac("sha256", getSessionSecret(options.env))
    .update(body)
    .digest("base64url");
  return `${body}.${sig}`;
}

export function verifySessionToken(
  token: string,
  options: { env?: Record<string, string | undefined>; nowMs?: number } = {},
): SessionIdentity | null {
  if (!token || typeof token !== "string") return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!body || !sig) return null;

  const expectedSig = crypto
    .createHmac("sha256", getSessionSecret(options.env))
    .update(body)
    .digest();
  let actualSig: Buffer;
  try {
    actualSig = b64urlDecode(sig);
  } catch {
    return null;
  }
  if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
    return null;
  }

  try {
    const parsed = JSON.parse(b64urlDecode(body).toString("utf8")) as Partial<SessionIdentity>;
    if (
      typeof parsed.user !== "string" ||
      !parsed.user ||
      (parsed.role !== "viewer" && parsed.role !== "operator") ||
      typeof parsed.exp !== "number" ||
      typeof parsed.iat !== "number"
    ) {
      return null;
    }
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    if (parsed.exp <= nowSec) return null;
    return parsed as SessionIdentity;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader: string | null | undefined): Record<string, string> {
  if (!cookieHeader) return {};
  const cookies: Record<string, string> = {};
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (name) {
      try {
        cookies[name] = decodeURIComponent(val);
      } catch {
        cookies[name] = val;
      }
    }
  }
  return cookies;
}

export function resolveSessionFromRequest(
  request: Request,
  env: Record<string, string | undefined> = process.env,
): SessionIdentity | null {
  const cookies = parseCookieHeader(request.headers.get("cookie"));
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const verified = verifySessionToken(cookieToken, { env });
    if (verified) return verified;
  }
  const authz = request.headers.get("authorization");
  if (authz && /^Bearer\s+/i.test(authz)) {
    const bearer = authz.replace(/^Bearer\s+/i, "").trim();
    const verified = verifySessionToken(bearer, { env });
    if (verified) return verified;
  }
  return null;
}

export function authConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(
    (env.DEEPAGENTS_ADMIN_USER?.trim() && env.DEEPAGENTS_ADMIN_PASSWORD_HASH?.trim()) ||
      (env.DEEPAGENTS_VIEWER_USER?.trim() && env.DEEPAGENTS_VIEWER_PASSWORD_HASH?.trim()),
  );
}

export function authenticateCredentials(
  username: string,
  password: string,
  env: Record<string, string | undefined> = process.env,
): { ok: true; user: string; role: AuthRole } | { ok: false; error: string } {
  const adminUser = env.DEEPAGENTS_ADMIN_USER?.trim();
  const adminHash = env.DEEPAGENTS_ADMIN_PASSWORD_HASH?.trim();
  const viewerUser = env.DEEPAGENTS_VIEWER_USER?.trim();
  const viewerHash = env.DEEPAGENTS_VIEWER_PASSWORD_HASH?.trim();

  if (!adminHash && !viewerHash) {
    return {
      ok: false,
      error: "Authentication is not configured (set DEEPAGENTS_ADMIN_USER and DEEPAGENTS_ADMIN_PASSWORD_HASH)",
    };
  }

  if (adminUser && adminHash && safeStringEqual(username, adminUser) && verifyPassword(password, adminHash)) {
    return { ok: true, user: adminUser, role: "operator" };
  }
  if (viewerUser && viewerHash && safeStringEqual(username, viewerUser) && verifyPassword(password, viewerHash)) {
    return { ok: true, user: viewerUser, role: "viewer" };
  }
  return { ok: false, error: "Invalid username or password" };
}

function safeStringEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function hasRole(session: SessionIdentity, required: AuthRole): boolean {
  if (required === "viewer") return session.role === "viewer" || session.role === "operator";
  return session.role === "operator";
}

export function requireAuth(
  request: Request,
  requiredRole: AuthRole = "viewer",
  env: Record<string, string | undefined> = process.env,
): { ok: true; session: SessionIdentity } | { ok: false; response: Response } {
  const session = resolveSessionFromRequest(request, env);
  if (!session) {
    return {
      ok: false,
      response: Response.json({ ok: false, error: "Authentication required" }, { status: 401 }),
    };
  }
  if (!hasRole(session, requiredRole)) {
    return {
      ok: false,
      response: Response.json(
        { ok: false, error: `Forbidden: "${requiredRole}" role required (signed in as "${session.role}")` },
        { status: 403 },
      ),
    };
  }
  return { ok: true, session };
}

export function shouldUseSecureCookie(
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const override = env.DEEPAGENTS_COOKIE_SECURE?.trim().toLowerCase();
  if (override === "true" || override === "1") return true;
  if (override === "false" || override === "0") return false;
  if (request) {
    const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
    if (proto === "https") return true;
    if (request.url.startsWith("https://")) return true;
    try {
      const host = new URL(request.url).hostname;
      if (host === "localhost" || host === "127.0.0.1" || host === "::1") return false;
    } catch {
      // ignore invalid URL
    }
    return env.NODE_ENV === "production";
  }
  return env.NODE_ENV === "production";
}

export function buildSessionCookieHeader(
  token: string,
  options: { maxAgeSec?: number; env?: Record<string, string | undefined>; secure?: boolean; request?: Request } = {},
): string {
  const env = options.env ?? process.env;
  const maxAge = options.maxAgeSec ?? DEFAULT_SESSION_TTL_SEC;
  const secure = options.secure ?? shouldUseSecureCookie(options.request, env);
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearSessionCookieHeader(
  options: { env?: Record<string, string | undefined>; request?: Request; secure?: boolean } = {},
): string {
  const env = options.env ?? process.env;
  const secure = options.secure ?? shouldUseSecureCookie(options.request, env);
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

/** Secrets that must never appear in logs, traces, artifacts or API responses. */
export function authSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const key of [
    "DEEPAGENTS_SESSION_SECRET",
    "DEEPAGENTS_ADMIN_PASSWORD_HASH",
    "DEEPAGENTS_VIEWER_PASSWORD_HASH",
  ]) {
    const val = env[key]?.trim();
    if (val && val.length >= 4) out.push(val);
  }
  return out;
}
