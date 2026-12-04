// Phase 7: per-session and global sliding-window rate limiter.
// Returns HTTP 429 with `Retry-After` when exceeded.

type WindowEntry = { timestamps: number[] };

const buckets = new Map<string, WindowEntry>();
const WINDOW_MS = 60_000;

export type RateLimitOptions = {
  scope?: string;
  sessionKey: string;
  sessionLimit?: number;
  globalLimit?: number;
  windowMs?: number;
  nowMs?: number;
};

export type RateLimitResult =
  | { allowed: true; remaining: number }
  | { allowed: false; retryAfterSec: number; scope: "session" | "global" };

function defaultSessionLimit(): number {
  const n = Number(process.env.DEEPAGENTS_RATE_LIMIT_PER_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 60;
}

function defaultGlobalLimit(): number {
  const n = Number(process.env.DEEPAGENTS_GLOBAL_RATE_LIMIT_PER_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 240;
}

function consumeBucket(key: string, limit: number, windowMs: number, now: number): { ok: boolean; remaining: number; retryAfterSec: number } {
  const entry = buckets.get(key) ?? { timestamps: [] };
  const cutoff = now - windowMs;
  entry.timestamps = entry.timestamps.filter((t) => t > cutoff);

  if (entry.timestamps.length >= limit) {
    const oldest = entry.timestamps[0] ?? now;
    const retryAfterMs = Math.max(1000, oldest + windowMs - now);
    buckets.set(key, entry);
    return {
      ok: false,
      remaining: 0,
      retryAfterSec: Math.ceil(retryAfterMs / 1000),
    };
  }

  entry.timestamps.push(now);
  buckets.set(key, entry);
  return {
    ok: true,
    remaining: Math.max(0, limit - entry.timestamps.length),
    retryAfterSec: 0,
  };
}

export function checkRateLimit(options: RateLimitOptions): RateLimitResult {
  const now = options.nowMs ?? Date.now();
  const windowMs = options.windowMs ?? WINDOW_MS;
  const scope = options.scope ?? "mutate";
  const sessionLimit = options.sessionLimit ?? defaultSessionLimit();
  const globalLimit = options.globalLimit ?? defaultGlobalLimit();

  const globalHit = consumeBucket(`global:${scope}`, globalLimit, windowMs, now);
  if (!globalHit.ok) {
    return { allowed: false, retryAfterSec: globalHit.retryAfterSec, scope: "global" };
  }

  const sessionHit = consumeBucket(`session:${scope}:${options.sessionKey}`, sessionLimit, windowMs, now);
  if (!sessionHit.ok) {
    return { allowed: false, retryAfterSec: sessionHit.retryAfterSec, scope: "session" };
  }

  return { allowed: true, remaining: sessionHit.remaining };
}

export function clientKeyFromRequest(request: Request, sessionUser?: string): string {
  if (sessionUser) return `user:${sessionUser}`;
  const fwd = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const realIp = request.headers.get("x-real-ip")?.trim();
  return `ip:${fwd || realIp || "local"}`;
}

export function requireRateLimit(
  request: Request,
  options: { scope?: string; sessionUser?: string; sessionLimit?: number; globalLimit?: number } = {},
): Response | null {
  const hit = checkRateLimit({
    scope: options.scope ?? "mutate",
    sessionKey: clientKeyFromRequest(request, options.sessionUser),
    sessionLimit: options.sessionLimit,
    globalLimit: options.globalLimit,
  });
  if (hit.allowed) return null;
  return Response.json(
    {
      ok: false,
      error: `Rate limit exceeded (${hit.scope}). Retry after ${hit.retryAfterSec}s.`,
    },
    {
      status: 429,
      headers: {
        "retry-after": String(hit.retryAfterSec),
      },
    },
  );
}

export function resetRateLimits(): void {
  buckets.clear();
}
