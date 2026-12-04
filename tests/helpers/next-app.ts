// Test adapter: invokes the Next.js route handlers directly, the same way the
// legacy suite invoked the standalone server. Production serves them via Next.
import { buildSessionCookieHeader, createSessionToken, type AuthRole } from "../../lib/server/auth";
import * as health from "../../app/api/health/route";
import * as authLogin from "../../app/api/auth/login/route";
import * as authLogout from "../../app/api/auth/logout/route";
import * as authSession from "../../app/api/auth/session/route";
import * as config from "../../app/api/config/route";
import * as configExport from "../../app/api/config/export/route";
import * as configTest from "../../app/api/config/test/route";
import * as agents from "../../app/api/agents/route";
import * as traces from "../../app/api/traces/route";
import * as traceById from "../../app/api/traces/[id]/route";
import * as office from "../../app/api/office/route";
import * as officeReset from "../../app/api/office/reset/route";
import * as context from "../../app/api/context/route";
import * as workflow from "../../app/api/workflow/route";
import * as runs from "../../app/api/runs/route";
import * as runById from "../../app/api/runs/[id]/route";
import * as runGate from "../../app/api/runs/[id]/gate/route";
import * as runCancel from "../../app/api/runs/[id]/cancel/route";
import * as runTests from "../../app/api/runs/[id]/tests/route";
import * as runTestById from "../../app/api/runs/[id]/tests/[testRunId]/route";
import * as runArtifacts from "../../app/api/runs/[id]/artifacts/route";
import * as runBundle from "../../app/api/runs/[id]/bundle/route";
import * as runEvents from "../../app/api/runs/[id]/events/route";

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type RouteModule = Record<string, unknown>;

export type TestRequestInit = RequestInit & {
  /**
   * Test-only auth seam (never enabled in production):
   * - omitted / true: injects a signed operator cookie unless headers already carry Cookie/Authorization
   * - false: sends no credentials (for 401 tests)
   * - { user, role }: signs a cookie for the specified identity
   */
  auth?: boolean | { user: string; role: AuthRole };
};

const routes: { path: string; module: RouteModule }[] = [
  { path: "/api/health", module: health },
  { path: "/api/auth/login", module: authLogin },
  { path: "/api/auth/logout", module: authLogout },
  { path: "/api/auth/session", module: authSession },
  { path: "/api/config", module: config },
  { path: "/api/config/export", module: configExport },
  { path: "/api/config/test", module: configTest },
  { path: "/api/agents", module: agents },
  { path: "/api/traces", module: traces },
  { path: "/api/office", module: office },
  { path: "/api/office/reset", module: officeReset },
  { path: "/api/context", module: context },
  { path: "/api/workflow", module: workflow },
  { path: "/api/runs", module: runs },
];

// Nested /api/runs/:id routes, matched in order of specificity.
const runTestDetailPattern = /^\/api\/runs\/([^/]+)\/tests\/([^/]+)$/;

const runRoutes: { pattern: RegExp; module: RouteModule }[] = [
  { pattern: /^\/api\/runs\/([^/]+)\/events$/, module: runEvents },
  { pattern: /^\/api\/runs\/([^/]+)\/tests$/, module: runTests },
  { pattern: /^\/api\/runs\/([^/]+)\/cancel$/, module: runCancel },
  { pattern: /^\/api\/runs\/([^/]+)\/gate$/, module: runGate },
  { pattern: /^\/api\/runs\/([^/]+)\/artifacts$/, module: runArtifacts },
  { pattern: /^\/api\/runs\/([^/]+)\/bundle$/, module: runBundle },
  { pattern: /^\/api\/runs\/([^/]+)$/, module: runById },
];

function withTestSession(init: TestRequestInit = {}): RequestInit {
  const { auth, ...rest } = init;
  if (process.env.NODE_ENV === "production") return rest;
  if (auth === false || process.env.DEEPAGENTS_TEST_UNAUTHENTICATED === "1") return rest;

  const headers = new Headers(rest.headers);
  if (!headers.has("cookie") && !headers.has("authorization")) {
    const identity =
      typeof auth === "object"
        ? auth
        : { user: process.env.DEEPAGENTS_TEST_USER ?? "test-operator", role: "operator" as const };
    const token = createSessionToken(identity);
    const cookiePair = buildSessionCookieHeader(token).split(";")[0];
    headers.set("cookie", cookiePair);
  }
  return { ...rest, headers };
}

async function dispatch(path: string, init: TestRequestInit = {}): Promise<Response> {
  const url = new URL(path, "http://localhost");
  const method = (init.method ?? "GET").toUpperCase();
  const request = new Request(url, withTestSession(init));

  const testDetailMatch = runTestDetailPattern.exec(url.pathname);
  if (testDetailMatch) {
    const handler = (runTestById as RouteModule)[method] as Handler | undefined;
    if (!handler) return Response.json({ ok: false, error: `no ${method} handler` }, { status: 404 });
    return handler(request, {
      params: Promise.resolve({
        id: decodeURIComponent(testDetailMatch[1]),
        testRunId: decodeURIComponent(testDetailMatch[2]),
      }),
    });
  }

  for (const candidate of runRoutes) {
    const match = candidate.pattern.exec(url.pathname);
    if (!match) continue;
    const handler = (candidate.module[method] as Handler | undefined);
    if (!handler) return Response.json({ ok: false, error: `no ${method} handler` }, { status: 404 });
    return handler(request, { params: Promise.resolve({ id: decodeURIComponent(match[1]) }) });
  }

  const traceMatch = /^\/api\/traces\/([^/]+)$/.exec(url.pathname);
  if (traceMatch) {
    const handler = (traceById as RouteModule)[method] as Handler | undefined;
    if (!handler) return Response.json({ ok: false, error: `no ${method} handler` }, { status: 404 });
    return handler(request, { params: Promise.resolve({ id: traceMatch[1] }) });
  }

  const route = routes.find((candidate) => candidate.path === url.pathname);
  const handler = route ? (route.module[method] as Handler | undefined) : undefined;
  if (!handler) return Response.json({ ok: false, error: `no route for ${method} ${url.pathname}` }, { status: 404 });
  return handler(request, { params: Promise.resolve({}) });
}

export const app = {
  async request(path: string, init?: TestRequestInit): Promise<Response> {
    try {
      return await dispatch(path, init);
    } catch (err) {
      return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
  withoutAuth(path: string, init?: RequestInit): Promise<Response> {
    return app.request(path, { ...(init ?? {}), auth: false });
  },
  asUser(user: string, role: AuthRole, path: string, init?: RequestInit): Promise<Response> {
    return app.request(path, { ...(init ?? {}), auth: { user, role } });
  },
};
