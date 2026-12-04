// Phase 9: Bounded per-run event hub, SSE replay buffer, gap signaling, and slow-client queue.
//
// Retention & recovery boundary:
//   - Retains the last `DEEPAGENTS_SSE_RETENTION_EVENTS` (default 500) redacted events per run
//     in memory and mirrors them to `<runDir>/events.jsonl` (compacted at 2x retention).
//   - Reconnecting SSE clients send `Last-Event-ID` (or `?afterSeq=`) to replay retained events;
//     if `Last-Event-ID` predates the earliest retained sequence, a `stream.gap` frame is sent
//     first so clients know to resynchronize via `GET /api/runs/:id`.
//   - IMPORTANT: SSE event replay is UI stream continuity only — NOT durable in-flight inner
//     LangGraph checkpointing (Phase 10). Process restarts still replay from the last completed
//     phase boundary recorded in `run.json`.

import fs from "node:fs";
import path from "node:path";
import {
  buildRedactedEnvelope,
  EVENT_SCHEMA_VERSION,
  type RunStreamEvent,
  type UnsequencedRunEvent,
} from "./events";

export function defaultRetentionLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = Number.parseInt(env.DEEPAGENTS_SSE_RETENTION_EVENTS ?? "", 10);
  if (!Number.isFinite(raw)) return 500;
  return Math.min(5000, Math.max(4, raw));
}

export function defaultClientBufferLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = Number.parseInt(env.DEEPAGENTS_SSE_CLIENT_BUFFER ?? "", 10);
  if (!Number.isFinite(raw)) return 128;
  return Math.min(2000, Math.max(4, raw));
}

function isTerminalEventType(type: RunStreamEvent["type"]): boolean {
  return type === "run.completed" || type === "run.failed" || type === "run.cancelled";
}

type Subscriber = {
  id: number;
  maxQueue: number;
  queue: RunStreamEvent[];
  droppedInBurst: number;
  closed: boolean;
  wake: (() => void) | null;
};

type RunChannel = {
  runId: string;
  runDir: string | null;
  retentionLimit: number;
  lastSeq: number;
  terminal: boolean;
  events: RunStreamEvent[];
  subscribers: Set<Subscriber>;
  diskWritesSinceCompact: number;
};

const channels = new Map<string, RunChannel>();
let nextSubscriberId = 1;

function eventsFilePath(runDir: string): string {
  return path.join(runDir, "events.jsonl");
}

function loadEventsFromDisk(runDir: string, retentionLimit: number): RunStreamEvent[] {
  const file = eventsFilePath(runDir);
  if (!fs.existsSync(file)) return [];
  try {
    const raw = fs.readFileSync(file, "utf8");
    const parsed: RunStreamEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed) as RunStreamEvent;
        if (typeof obj?.seq === "number" && typeof obj?.type === "string") {
          parsed.push(obj);
        }
      } catch {
        // Ignore truncated trailing line if any
      }
    }
    return parsed.slice(-retentionLimit);
  } catch {
    return [];
  }
}

function appendEventToDisk(channel: RunChannel, event: RunStreamEvent): void {
  if (!channel.runDir) return;
  try {
    if (!fs.existsSync(channel.runDir)) return;
    const file = eventsFilePath(channel.runDir);
    fs.appendFileSync(file, JSON.stringify(event) + "\n", "utf8");
    channel.diskWritesSinceCompact += 1;
    if (channel.diskWritesSinceCompact >= channel.retentionLimit * 2) {
      channel.diskWritesSinceCompact = 0;
      const body = channel.events.map((e) => JSON.stringify(e)).join("\n") + "\n";
      fs.writeFileSync(file, body, "utf8");
    }
  } catch {
    // Best-effort mirror; never crash the agent run on telemetry disk error.
  }
}

function ensureChannel(
  runId: string,
  options: { runDir?: string | null; retentionLimit?: number } = {},
): RunChannel {
  let channel = channels.get(runId);
  const limit = options.retentionLimit ?? defaultRetentionLimit();

  if (!channel) {
    const diskEvents = options.runDir ? loadEventsFromDisk(options.runDir, limit) : [];
    const lastSeq = diskEvents.length > 0 ? diskEvents[diskEvents.length - 1].seq : 0;
    const terminal = diskEvents.some((e) => isTerminalEventType(e.type));
    channel = {
      runId,
      runDir: options.runDir ?? null,
      retentionLimit: limit,
      lastSeq,
      terminal,
      events: diskEvents,
      subscribers: new Set(),
      diskWritesSinceCompact: 0,
    };
    channels.set(runId, channel);
    return channel;
  }

  if (options.runDir && !channel.runDir) {
    channel.runDir = options.runDir;
    if (channel.events.length === 0) {
      const diskEvents = loadEventsFromDisk(options.runDir, channel.retentionLimit);
      channel.events = diskEvents;
      channel.lastSeq = diskEvents.length > 0 ? diskEvents[diskEvents.length - 1].seq : 0;
      channel.terminal = diskEvents.some((e) => isTerminalEventType(e.type));
    }
  }
  if (options.retentionLimit && options.retentionLimit !== channel.retentionLimit) {
    channel.retentionLimit = options.retentionLimit;
    if (channel.events.length > limit) {
      channel.events.splice(0, channel.events.length - limit);
    }
  }
  return channel;
}

function enqueueForSubscriber(sub: Subscriber, runId: string, event: RunStreamEvent): void {
  if (sub.closed) return;

  if (sub.queue.length >= sub.maxQueue) {
    // Slow-client overflow policy: drop oldest non-terminal queued frame(s) and
    // coalesce into a single leading `stream.gap` notice so the producer never blocks.
    if (sub.queue[0]?.type === "stream.gap" && sub.queue[0].payload?.reason === "slow_client_buffer_overflow") {
      sub.queue.shift();
    }
    // Evict one oldest non-terminal frame if available
    const dropIdx = sub.queue.findIndex((item) => !isTerminalEventType(item.type));
    if (dropIdx !== -1) {
      sub.queue.splice(dropIdx, 1);
      sub.droppedInBurst += 1;
    }

    const nextAfterGap = sub.queue[0]?.seq ?? event.seq;
    const gapEvent: RunStreamEvent = {
      version: EVENT_SCHEMA_VERSION,
      runId,
      seq: Math.max(0, nextAfterGap - 1),
      ts: new Date().toISOString(),
      type: "stream.gap",
      phaseId: event.phaseId,
      agentId: null,
      parentAgentId: null,
      namespace: [],
      payload: {
        reason: "slow_client_buffer_overflow",
        droppedCount: sub.droppedInBurst,
        resumedAtSeq: nextAfterGap,
      },
    };
    sub.queue.unshift(gapEvent);
    while (sub.queue.length >= sub.maxQueue) {
      const idx = sub.queue.findIndex((item, i) => i > 0 && !isTerminalEventType(item.type));
      if (idx === -1) break;
      sub.queue.splice(idx, 1);
      sub.droppedInBurst += 1;
      gapEvent.payload.droppedCount = sub.droppedInBurst;
      gapEvent.payload.resumedAtSeq = sub.queue[1]?.seq ?? event.seq;
    }
  } else {
    sub.droppedInBurst = 0;
  }

  sub.queue.push(event);
  if (sub.wake) {
    const fn = sub.wake;
    sub.wake = null;
    fn();
  }
}

export function publishRunEvent(
  runId: string,
  event: UnsequencedRunEvent,
  options: { runDir?: string | null; secrets?: string[]; retentionLimit?: number } = {},
): RunStreamEvent {
  const channel = ensureChannel(runId, {
    runDir: options.runDir,
    retentionLimit: options.retentionLimit,
  });
  channel.lastSeq += 1;
  const envelope = buildRedactedEnvelope({
    runId,
    seq: channel.lastSeq,
    event,
    secrets: options.secrets ?? [],
  });

  channel.events.push(envelope);
  if (channel.events.length > channel.retentionLimit) {
    channel.events.splice(0, channel.events.length - channel.retentionLimit);
  }
  if (isTerminalEventType(envelope.type)) {
    channel.terminal = true;
  }

  appendEventToDisk(channel, envelope);

  for (const sub of channel.subscribers) {
    enqueueForSubscriber(sub, runId, envelope);
  }

  return envelope;
}

export function getRetainedRunEvents(
  runId: string,
  options: { runDir?: string | null; afterSeq?: number } = {},
): {
  events: RunStreamEvent[];
  earliestSeq: number | null;
  latestSeq: number;
  gap: { requestedAfterSeq: number; earliestRetainedSeq: number; missedCount: number } | null;
  terminal: boolean;
} {
  const channel = ensureChannel(runId, { runDir: options.runDir });
  const afterSeq = Math.max(0, Math.trunc(options.afterSeq ?? 0));
  const earliestSeq = channel.events.length > 0 ? channel.events[0].seq : null;
  const latestSeq = channel.lastSeq;

  const gap =
    earliestSeq !== null && earliestSeq > afterSeq + 1
      ? {
          requestedAfterSeq: afterSeq,
          earliestRetainedSeq: earliestSeq,
          missedCount: earliestSeq - afterSeq - 1,
        }
      : null;

  const events = channel.events.filter((e) => e.seq > afterSeq);
  return { events, earliestSeq, latestSeq, gap, terminal: channel.terminal };
}

export type RunEventSubscription = {
  next(): Promise<IteratorResult<RunStreamEvent>>;
  close(): void;
  readonly isClosed: boolean;
};

export function subscribeRunEvents(
  runId: string,
  options: {
    runDir?: string | null;
    afterSeq?: number;
    maxClientQueue?: number;
    closeOnTerminal?: boolean;
  } = {},
): RunEventSubscription {
  const channel = ensureChannel(runId, { runDir: options.runDir });
  const maxQueue = Math.max(4, options.maxClientQueue ?? defaultClientBufferLimit());
  const closeOnTerminal = options.closeOnTerminal ?? true;
  const afterSeq = Math.max(0, Math.trunc(options.afterSeq ?? 0));

  const sub: Subscriber = {
    id: nextSubscriberId++,
    maxQueue,
    queue: [],
    droppedInBurst: 0,
    closed: false,
    wake: null,
  };

  // Seed replay frames synchronously before registering for live broadcasts so no sequence is missed or duplicated.
  const earliestSeq = channel.events.length > 0 ? channel.events[0].seq : null;
  if (earliestSeq !== null && earliestSeq > afterSeq + 1) {
    sub.queue.push({
      version: EVENT_SCHEMA_VERSION,
      runId,
      seq: earliestSeq - 1,
      ts: new Date().toISOString(),
      type: "stream.gap",
      phaseId: null,
      agentId: null,
      parentAgentId: null,
      namespace: [],
      payload: {
        reason: "retention_window_exceeded",
        requestedAfterSeq: afterSeq,
        earliestRetainedSeq: earliestSeq,
        missedCount: earliestSeq - afterSeq - 1,
      },
    });
  }

  for (const ev of channel.events) {
    if (ev.seq > afterSeq) {
      enqueueForSubscriber(sub, runId, ev);
    }
  }

  const alreadyTerminalAndDrained = closeOnTerminal && channel.terminal;
  if (!alreadyTerminalAndDrained) {
    channel.subscribers.add(sub);
  }

  const close = () => {
    if (sub.closed) return;
    sub.closed = true;
    channel.subscribers.delete(sub);
    if (sub.wake) {
      const fn = sub.wake;
      sub.wake = null;
      fn();
    }
  };

  return {
    get isClosed() {
      return sub.closed;
    },
    close,
    async next(): Promise<IteratorResult<RunStreamEvent>> {
      while (true) {
        if (sub.queue.length > 0) {
          const item = sub.queue.shift()!;
          if (sub.queue.length === 0) sub.droppedInBurst = 0;
          if (closeOnTerminal && isTerminalEventType(item.type)) {
            close();
          }
          return { value: item, done: false };
        }
        if (sub.closed || (closeOnTerminal && channel.terminal)) {
          close();
          return { value: undefined as unknown as RunStreamEvent, done: true };
        }
        await new Promise<void>((resolve) => {
          sub.wake = resolve;
        });
      }
    },
  };
}

export function activeSubscriberCount(runId: string): number {
  return channels.get(runId)?.subscribers.size ?? 0;
}

export function formatSseFrame(event: RunStreamEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function formatSseComment(comment: string): string {
  return `: ${comment.replace(/[\r\n]+/g, " ")}\n\n`;
}

/** Test helper: clears in-memory channels. */
export function resetRunEventStore(): void {
  for (const channel of channels.values()) {
    for (const sub of channel.subscribers) {
      sub.closed = true;
      sub.wake?.();
    }
    channel.subscribers.clear();
  }
  channels.clear();
}
