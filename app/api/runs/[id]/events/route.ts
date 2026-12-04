import { guardViewer } from "../../../../../lib/server/guard";
import { json } from "../../../../../lib/server/http";
import {
  defaultClientBufferLimit,
  formatSseComment,
  formatSseFrame,
  subscribeRunEvents,
} from "../../../../../lib/server/agents/event-store";
import { RunManager, isValidRunId, runsRoot } from "../../../../../lib/server/agents/runs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function parseNonNegativeInt(raw: string | null | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  const auth = guardViewer(request);
  if (!auth.ok) return auth.response;

  const { id } = await context.params;
  if (!id || !isValidRunId(id)) {
    return json({ ok: false, error: "invalid run id" }, 400);
  }

  const manager = new RunManager(runsRoot());
  const run = manager.tryLoadRun(id);
  if (!run) {
    return json({ ok: false, error: `no run ${id}` }, 404);
  }

  const url = new URL(request.url);
  const lastEventIdHeader = request.headers.get("last-event-id");
  const afterSeq =
    lastEventIdHeader !== null
      ? parseNonNegativeInt(lastEventIdHeader)
      : parseNonNegativeInt(url.searchParams.get("afterSeq"));
  const replayOnly = url.searchParams.get("replayOnly") === "1";

  const requestedQueue = Number.parseInt(url.searchParams.get("maxQueue") ?? "", 10);
  const maxClientQueue = Number.isFinite(requestedQueue)
    ? Math.min(2000, Math.max(4, requestedQueue))
    : defaultClientBufferLimit();

  const rawHb = Number.parseInt(
    url.searchParams.get("heartbeatMs") ?? process.env.DEEPAGENTS_SSE_HEARTBEAT_MS ?? "15000",
    10,
  );
  const heartbeatMs = Number.isFinite(rawHb) ? Math.min(60_000, Math.max(250, rawHb)) : 15_000;

  const isAlreadyTerminal =
    run.status === "completed" || run.status === "failed" || run.status === "dry-run";
  const subscription = subscribeRunEvents(id, {
    runDir: manager.runDir(id),
    afterSeq,
    maxClientQueue,
    closeOnTerminal: true,
  });

  const encoder = new TextEncoder();
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    subscription.close();
  };

  request.signal?.addEventListener("abort", cleanup, { once: true });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const safeEnqueue = (chunk: string): boolean => {
        if (cleanedUp) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          cleanup();
          return false;
        }
      };

      const safeClose = () => {
        cleanup();
        try {
          controller.close();
        } catch {
          // Already closed
        }
      };

      if (!safeEnqueue(formatSseComment(`connected run=${id} afterSeq=${afterSeq}`))) {
        return;
      }

      if (replayOnly || isAlreadyTerminal) {
        // Drain all retained events (and gap notice if any) then close immediately.
        subscription.close();
        while (true) {
          const step = await subscription.next();
          if (step.done) break;
          if (!safeEnqueue(formatSseFrame(step.value))) return;
        }
        safeClose();
        return;
      }

      heartbeatTimer = setInterval(() => {
        safeEnqueue(formatSseComment(`heartbeat ${new Date().toISOString()}`));
      }, heartbeatMs);

      try {
        while (!cleanedUp) {
          const step = await subscription.next();
          if (step.done) break;
          if (!safeEnqueue(formatSseFrame(step.value))) return;
        }
      } finally {
        safeClose();
      }
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
