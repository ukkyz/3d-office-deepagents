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
];

async function dispatch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(path, "http://localhost");
  const method = (init.method ?? "GET").toUpperCase();
  const request = new Request(url, init);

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
