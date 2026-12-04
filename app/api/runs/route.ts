import { handle, json } from "../../../lib/server/http";
import { guardOperator, guardViewer } from "../../../lib/server/guard";
import { listRunEntries } from "../../../lib/server/agents/service";
import { executeAgentRun, startAgentRunBackground } from "../../../lib/server/agents/runner";
import { StartRunRequestSchema } from "../../../lib/server/agents/schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handle(async () => {
    const auth = guardViewer(request);
    if (!auth.ok) return auth.response;

    const url = new URL(request.url);
    const status = url.searchParams.get("status");
    const limit = Number(url.searchParams.get("limit") ?? 100);
    const { runs, counts } = listRunEntries();
    const filtered = status ? runs.filter((run) => run.status === status) : runs;
    return json({
      ok: true,
      count: filtered.length,
      counts,
      runs: filtered.slice(0, Number.isFinite(limit) && limit > 0 ? limit : 100),
    });
  });
}

/**
 * Starts a real delivery run.
 * - Default (`async` omitted/false): awaits up to the first gate (G1) and returns 200.
 * - Live streaming (`async: true`): creates the run synchronously, kicks off execution in
 *   the background, and returns 202 Accepted immediately so `/api/runs/:id/events` can stream
 *   every phase and subagent event in real time.
 */
export async function POST(request: Request) {
  return handle(async () => {
    const auth = guardOperator(request, { rateLimitKey: "runs-start" });
    if (!auth.ok) return auth.response;

    const body = await request.json().catch(() => ({}));
    const parsed = StartRunRequestSchema.safeParse(body);
    if (!parsed.success) {
      return json(
        {
          ok: false,
          error: `invalid run request — ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        },
        400,
      );
    }

    const runArgs = {
      title: parsed.data.title,
      requestType: parsed.data.requestType,
      iterations: parsed.data.iterations,
      autoApprove: parsed.data.autoApprove,
      dryRun: parsed.data.dryRun,
      targetUrl: parsed.data.targetUrl,
      budget: parsed.data.budget,
    };

    try {
      if (parsed.data.async && !parsed.data.dryRun) {
        const started = await startAgentRunBackground(runArgs);
        return json(
          {
            ok: true,
            accepted: true,
            run: started.run,
            dir: started.dir,
            awaitingGate: null,
            artifacts: [],
          },
          202,
        );
      }

      const result = await executeAgentRun(runArgs);
      return json({
        ok: true,
        run: result.run,
        dir: result.dir,
        awaitingGate: result.awaitingGate ?? null,
        artifacts: result.artifacts ?? [],
      });
    } catch (err) {
      const attached = (err as { run?: unknown }).run;
      if (attached) {
        return json({ ok: false, error: (err as Error).message, run: attached }, 500);
      }
      throw err;
    }
  });
}
