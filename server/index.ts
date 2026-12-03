// One port for the office: dist/ static files plus the /api/* configuration API.
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { bindingSchema, ConfigError, loadConfig, saveConfig } from "./config/store.js";
import { PROVIDERS, PROVIDER_BY_ID } from "./llm/providers.js";
import { allAgentStatuses, anyConfigured, resolveBinding, type AgentStatus } from "./llm/registry.js";
import { probeBinding } from "./llm/probe.js";
import { AGENT_BY_ID, AGENTS } from "./org.js";

const DIST = fileURLToPath(new URL("../dist", import.meta.url));
const PORT = Number(process.env.PORT || 8787);

function pkgVersion(name: string): string | null {
  try {
    return JSON.parse(readFileSync(new URL(import.meta.resolve(`${name}/package.json`)), "utf8")).version as string;
  } catch {
    return null;
  }
}

type TreeNode = {
  id: string;
  name: string;
  role: string;
  tier: number;
  reportsTo: string | null;
  provider: string | null;
  model: string | null;
  label: string;
  configured: boolean;
  source: string | null;
  children: TreeNode[];
};

function tree(statuses: AgentStatus[]): TreeNode | null {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const build = (id: string): TreeNode | null => {
    const s = byId.get(id);
    if (!s) return null;
    return {
      id: s.id,
      name: s.name,
      role: s.role,
      tier: s.tier,
      reportsTo: s.boss,
      provider: s.provider,
      model: s.model,
      label: s.label,
      configured: s.configured,
      source: s.source,
      children: AGENTS.filter((a) => a.boss === id).map((a) => build(a.id)).filter((n): n is TreeNode => n !== null),
    };
  };
  return build("aria");
}

function configView() {
  const loaded = loadConfig();
  const agents = allAgentStatuses(loaded.config);
  return { loaded, agents, configured: anyConfigured(agents) };
}

export const app = new Hono();

app.onError((err, c) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error("[server]", message);
  return c.json({ ok: false, error: message }, err instanceof ConfigError ? 400 : 500);
});

app.get("/api/health", (c) =>
  c.json({
    ok: true,
    name: "3d-office-deepagents",
    deepagents: pkgVersion("deepagents"),
    langchain: pkgVersion("langchain"),
    node: process.version,
    uptimeSec: Math.round(process.uptime()),
    phase: 1,
  }),
);

app.get("/api/config", (c) => {
  const { loaded, agents, configured } = configView();
  return c.json({
    ok: true,
    source: loaded.source,
    warnings: loaded.warnings,
    providers: PROVIDERS,
    config: loaded.config,
    agents,
    configured,
    liveRuns: false, // the agent graph arrives in Phase 2
  });
});

app.put("/api/config", async (c) => {
  const body = await c.req.json().catch(() => undefined);
  if (body === undefined) return c.json({ ok: false, error: "expected a JSON body" }, 400);
  try {
    const config = saveConfig(body);
    const agents = allAgentStatuses(config);
    return c.json({ ok: true, config, agents, configured: anyConfigured(agents) });
  } catch (err) {
    if (err instanceof ConfigError) return c.json({ ok: false, error: err.message }, 400);
    throw err;
  }
});

app.post("/api/config/test", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { agentId?: string; binding?: Record<string, unknown> };
  const agent = body.agentId ? AGENT_BY_ID[body.agentId] : undefined;
  if (body.agentId && !agent) return c.json({ ok: false, error: `unknown agent "${body.agentId}"` }, 404);
  if (!agent && !body.binding) return c.json({ ok: false, error: "expected an agentId or a binding to test" }, 400);

  const resolved = agent ? resolveBinding(agent, loadConfig().config) : null;
  const merged = { ...(resolved?.binding ?? {}), ...(body.binding ?? {}) };
  if (merged.provider && !PROVIDER_BY_ID[merged.provider as keyof typeof PROVIDER_BY_ID]) {
    return c.json({ ok: false, error: `unknown provider "${String(merged.provider)}"` }, 400);
  }
  const parsed = bindingSchema.safeParse(merged);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "binding"}: ${i.message}`).join("; ");
    return c.json({ ok: false, error: `invalid binding — ${detail}` }, 400);
  }
  const result = await probeBinding(parsed.data);
  return c.json({ ...result, agentId: agent?.id ?? null });
});

app.get("/api/agents", (c) => {
  const { agents, configured } = configView();
  return c.json({ ok: true, count: AGENTS.length, configured, agents, tree: tree(agents) });
});

app.get("/", serveStatic({ path: "./dist/index.html" }));
app.use("/*", serveStatic({ root: DIST }));
app.notFound((c) => {
  if (c.req.path.startsWith("/api/")) return c.json({ ok: false, error: `no route for ${c.req.path}` }, 404);
  return c.html(readFileSync(`${DIST}/index.html`, "utf8"));
});

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  const { loaded, agents } = configView();
  for (const warning of loaded.warnings) console.warn("[config]", warning);
  serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) => {
    console.log(`office + api on http://localhost:${info.port}  (config: ${loaded.source}, ${agents.filter((a) => a.configured).length}/${agents.length} agents configured)`);
  });
}
