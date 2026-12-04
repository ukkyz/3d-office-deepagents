import { handle, json } from "../../../../../lib/server/http";
import { GateDecisionRequestSchema } from "../../../../../lib/server/agents/schemas";
import { RunManager } from "../../../../../lib/server/agents/runs";
import { resumeRun } from "../../../../../lib/server/agents/runner";
import { getRunDetail } from "../../../../../lib/server/agents/service";
import { runsRoot } from "../../../../../lib/server/agents/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Submits an operator decision for the gate a run is waiting on.
 * An approval resumes the graph; a rejection either sends the phase back to
 * rework (while attempts remain) or fails the run cleanly.
 */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return handle(async () => {
    const { id } = await context.params;
    if (!id || id.includes("..") || id.includes("/") || id.includes("\\")) {
      return json({ ok: false, error: "invalid run id" }, 400);
    }
    const manager = new RunManager(runsRoot());
    const existing = manager.tryLoadRun(id);
    if (!existing) return json({ ok: false, error: `no run ${id}` }, 404);

    const body = await request.json().catch(() => ({}));
    const parsed = GateDecisionRequestSchema.safeParse(body);
    if (!parsed.success) {
      return json(
        {
          ok: false,
          error: `invalid gate decision — ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
        },
        400,
      );
    }
    const gateId = parsed.data.gateId ?? existing.currentGateId ?? undefined;
    if (!gateId) return json({ ok: false, error: "run has no gate awaiting approval" }, 409);
    const gate = existing.gates.find((g) => g.id === gateId);
    if (!gate) return json({ ok: false, error: `unknown gate ${gateId}` }, 404);
    if (gate.status !== "awaiting_approval") {
      return json({ ok: false, error: `gate ${gateId} is "${gate.status}", not "awaiting_approval"` }, 409);
    }

    try {
      const result = await resumeRun({
        runId: id,
        gateId,
        decision: parsed.data.decision,
        reviewer: parsed.data.reviewer,
        note: parsed.data.note,
      });
      const detail = getRunDetail(id);
      return json({
        ok: true,
        run: result.run,
        awaitingGate: result.awaitingGate ?? null,
        artifacts: detail?.artifacts ?? [],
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
