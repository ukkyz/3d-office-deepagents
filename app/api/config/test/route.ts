import { handle, json } from "../../../../lib/server/http";
import { ensureOffice, probeTarget } from "../../../../lib/server/app";
import { bindingSchema, loadConfig } from "../../../../lib/server/config/store";
import { openDb } from "../../../../lib/server/db/client";
import { recordProbe } from "../../../../lib/server/db/repository";
import { guardOperator } from "../../../../lib/server/guard";
import { PROVIDER_BY_ID } from "../../../../lib/server/llm/providers";
import { probeBinding } from "../../../../lib/server/llm/probe";
import { resolveBinding } from "../../../../lib/server/llm/registry";
import { AGENT_BY_ID } from "../../../../lib/server/org";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "config-test" });
    if (!auth.ok) return auth.response;

    const body = (await request.json().catch(() => ({}))) as {
      agentId?: string;
      binding?: Record<string, unknown>;
      scope?: string;
    };
    await ensureOffice();
    const agent = body.agentId ? AGENT_BY_ID[body.agentId] : undefined;
    if (body.agentId && !agent) return json({ ok: false, error: `unknown agent "${body.agentId}"` }, 404);
    if (!agent && !body.binding) return json({ ok: false, error: "expected an agentId or a binding to test" }, 400);

    const db = await openDb();
    const resolved = agent ? resolveBinding(agent, (await loadConfig()).config) : null;
    const merged = { ...(resolved?.binding ?? {}), ...(body.binding ?? {}) };
    if (merged.provider && !PROVIDER_BY_ID[merged.provider as keyof typeof PROVIDER_BY_ID]) {
      return json({ ok: false, error: `unknown provider "${String(merged.provider)}"` }, 400);
    }
    const parsed = bindingSchema.safeParse(merged);
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "binding"}: ${i.message}`).join("; ");
      return json({ ok: false, error: `invalid binding — ${detail}` }, 400);
    }
    const target = probeTarget(body, agent?.id ?? null);
    const result = await probeBinding(parsed.data, {
      context: { agentId: agent?.id ?? null, scope: target.scope, ref: target.ref, kind: "probe" },
    });
    await recordProbe(db, target.scope, target.ref, result);
    return json({ ...result, agentId: agent?.id ?? null });
  });
}
