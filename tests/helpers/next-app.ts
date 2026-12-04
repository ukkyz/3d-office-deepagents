// Test adapter: invokes the Next.js route handlers directly, the same way the
// legacy suite invoked the standalone server. Production serves them via Next.
import * as health from "../../app/api/health/route";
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
import * as runArtifacts from "../../app/api/runs/[id]/artifacts/route";
import * as runBundle from "../../app/api/runs/[id]/bundle/route";

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
type RouteModule = Record<string, unknown>;

const routes: { path: string; module: RouteModule }[] = [
  { path: "/api/health", module: health },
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
const runRoutes: { pattern: RegExp; module: RouteModule; scoped: boolean }[] = [
  { pattern: /^\/api\/runs\/([^/]+)\/gate$/, module: runGate, scoped: true },
  { pattern: /^\/api\/runs\/([^/]+)\/artifacts$/, module: runArtifacts, scoped: true },
  { pattern: /^\/api\/runs\/([^/]+)\/bundle$/, module: runBundle, scoped: true },
  { pattern: /^\/api\/runs\/([^/]+)$/, module: runById, scoped: true },
];

async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(path, "http://localhost");
  const method = (init.method ?? "GET").toUpperCase();
  const request = new Request(url, init);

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
  async request(path: string, init?: RequestInit): Promise<Response> {
    try {
      return await dispatch(path, init);
    } catch (err) {
      return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
    }
  },
};
