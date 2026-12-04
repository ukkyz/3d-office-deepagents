import { handle, json } from "../../../../../lib/server/http";
import { guardViewer } from "../../../../../lib/server/guard";
import { getRunArtifacts } from "../../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Persisted artifacts + the rendered playbook/Gherkin/spec for one run. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
      return json({ ok: false, error: "invalid run id" }, 400);
    }
    const view = getRunArtifacts(id);
    if (!view) return json({ ok: false, error: `no run ${id}` }, 404);
    return json({
      ok: true,
      runId: view.runId,
      complete: view.manifest.complete,
      missing: view.manifest.missing,
      kinds: view.manifest.kinds.map((k) => ({ kind: k.kind, present: k.present, files: k.files })),
      artifacts: view.entries,
      playbook: view.playbook,
    });
  });
}
