import { handle, json } from "../../../../../lib/server/http";
import { guardViewer } from "../../../../../lib/server/guard";
import { getRunBundle } from "../../../../../lib/server/agents/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Streams the delivery bundle (PLAYBOOK.md, Gherkin, Playwright spec + config,
 * artifact manifest) as a store-only ZIP built on the server.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const { id } = await context.params;
    if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
      return json({ ok: false, error: "invalid run id" }, 400);
    }
    const bundle = getRunBundle(id);
    if (!bundle) return json({ ok: false, error: `no run ${id}` }, 404);

    const download = new URL(request.url).searchParams.get("download") !== "0";
    const headers: Record<string, string> = {
      "content-type": "application/zip",
      "content-length": String(bundle.bytes.length),
      "cache-control": "no-store",
      "x-bundle-files": String(bundle.playbook.files.length),
      "x-bundle-warnings": String(bundle.playbook.warnings.length),
    };
    if (download) headers["content-disposition"] = `attachment; filename="${bundle.zipName}"`;
    return new Response(new Uint8Array(bundle.bytes), { status: 200, headers });
  });
}
