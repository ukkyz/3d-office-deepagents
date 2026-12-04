// Phase 9: Versioned, redacted event envelope and LangGraph stream normalizer.
//
// Security invariants:
//   1. Every string and nested object in `payload` passes through `redactDeep`
//      against collected run secrets + inline credential patterns.
//   2. System prompts, full message histories, raw file contents, and arbitrary
//      tool argument/result blobs are NEVER included in stream payloads.
//   3. `agentId` is ONLY populated when determinable as a known office agent from
//      `org.js` (`AGENT_BY_ID`). Unknown subgraph namespaces produce `agentId: null`
//      rather than inventing or guessing an identity.

import { AGENT_BY_ID } from "../org";
import { redactDeep, redactSecrets } from "../redact";
import type { PhaseOutput } from "./schemas";

export const EVENT_SCHEMA_VERSION = "1.0" as const;

export type RunEventType =
  | "run.started"
  | "run.paused"
  | "run.resumed"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "phase.started"
  | "phase.completed"
  | "agent.delegated"
  | "agent.working"
  | "agent.tool_called"
  | "agent.message"
  | "agent.completed"
  | "artifact.written"
  | "artifact.synthesized"
  | "tests.started"
  | "tests.completed"
  | "tdd.checked"
  | "gate.opened"
  | "gate.decided"
  | "model.fallback"
  | "stream.gap"
  | "stream.heartbeat";

export type RunStreamEvent = {
  version: typeof EVENT_SCHEMA_VERSION;
  runId: string;
  seq: number;
  ts: string;
  type: RunEventType;
  phaseId: string | null;
  agentId: string | null;
  parentAgentId: string | null;
  namespace: string[];
  payload: Record<string, unknown>;
};

export type UnsequencedRunEvent = Omit<RunStreamEvent, "version" | "runId" | "seq" | "ts"> & {
  ts?: string;
};

function knownOfficeAgentId(candidate: unknown): string | null {
  if (typeof candidate !== "string" || !candidate) return null;
  return Object.prototype.hasOwnProperty.call(AGENT_BY_ID, candidate) ? candidate : null;
}

function sanitizeNamespace(ns: unknown): string[] {
  if (!Array.isArray(ns)) return [];
  return ns
    .slice(0, 12)
    .map((segment) => String(segment ?? "").slice(0, 96))
    .filter(Boolean);
}

function safeSnippet(raw: unknown, secrets: string[], maxLen = 140): string {
  if (typeof raw !== "string") return "";
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact) return "";
  const redacted = redactSecrets(compact, secrets);
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen - 1)}…` : redacted;
}

/** Extracts only non-sensitive structural metadata from a tool call's args. */
function safeToolMetadata(toolName: string, rawArgs: unknown, secrets: string[]): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return {};
  const args = rawArgs as Record<string, unknown>;
  if (toolName === "write_run_artifact" || toolName === "read_run_artifact") {
    const artifact = args.artifact as { kind?: unknown } | undefined;
    return {
      ...(typeof args.filePath === "string" ? { filePath: safeSnippet(args.filePath, secrets, 80) } : {}),
      ...(typeof artifact?.kind === "string" ? { artifactKind: artifact.kind } : {}),
    };
  }
  if (toolName === "write_file" || toolName === "edit_file" || toolName === "read_file" || toolName === "delete") {
    return typeof args.file_path === "string"
      ? { filePath: safeSnippet(args.file_path, secrets, 80) }
      : {};
  }
  if (toolName === "ls" || toolName === "glob" || toolName === "grep") {
    return typeof args.path === "string" ? { path: safeSnippet(args.path, secrets, 80) } : {};
  }
  if (toolName === "run_tests") {
    return {
      specCount: Array.isArray(args.specPaths) ? args.specPaths.length : 0,
      ...(typeof args.phase === "string" ? { testPhase: args.phase } : {}),
    };
  }
  if (toolName === "write_todos") {
    return {
      todoCount: Array.isArray(args.todos) ? args.todos.length : 0,
    };
  }
  return {};
}

export function buildRedactedEnvelope(args: {
  runId: string;
  seq: number;
  event: UnsequencedRunEvent;
  secrets: string[];
}): RunStreamEvent {
  const { runId, seq, event, secrets } = args;
  const agentId = knownOfficeAgentId(event.agentId);
  const parentAgentId = knownOfficeAgentId(event.parentAgentId);
  const safePayload = (redactDeep(event.payload ?? {}, secrets) as Record<string, unknown>) ?? {};

  return {
    version: EVENT_SCHEMA_VERSION,
    runId,
    seq,
    ts: event.ts ?? new Date().toISOString(),
    type: event.type,
    phaseId: event.phaseId ?? null,
    agentId,
    parentAgentId,
    namespace: sanitizeNamespace(event.namespace).map((s) => redactSecrets(s, secrets)),
    payload: safePayload,
  };
}

type ToolCallLike = {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
};

/**
 * Stateful per-phase LangGraph stream normalizer.
 * Accepts chunks from `graph.stream(..., { streamMode: ["updates", "messages", "custom", "values"], subgraphs: true })`
 * (either `[ns, mode, data]` 3-tuples or `[mode, data]` 2-tuples) and produces normalized
 * `UnsequencedRunEvent` records plus the final root `structuredResponse`.
 */
export class StreamChunkNormalizer {
  private readonly rootAgentId: string | null;
  private readonly phaseId: string;
  private readonly secrets: string[];
  private readonly namespaceAgents = new Map<string, string>();
  private readonly seenToolCallIds = new Set<string>();
  private readonly workingEmittedForNs = new Set<string>();
  private readonly completedEmittedForNs = new Set<string>();
  private latestStructuredResponse: PhaseOutput | undefined;

  constructor(options: { rootAgentId: string; phaseId: string; secrets?: string[] }) {
    this.rootAgentId = knownOfficeAgentId(options.rootAgentId);
    this.phaseId = options.phaseId;
    this.secrets = options.secrets ?? [];
    if (this.rootAgentId) {
      this.namespaceAgents.set("", this.rootAgentId);
    }
  }

  get structuredResponse(): PhaseOutput | undefined {
    return this.latestStructuredResponse;
  }

  private nsKey(ns: string[]): string {
    return ns.join("/");
  }

  /**
   * Resolves `[agentId, parentAgentId]` for a namespace without guessing.
   * - Root namespace `[]` maps to `[rootAgentId, null]`.
   * - Subgraph namespace `ns` maps to `agentId` ONLY if observed via `lc_agent_name`
   *   (validated against `org.js`). Otherwise `agentId` is `null`.
   * - `parentAgentId` resolves from `ns.slice(0, -1)` when `ns.length >= 1`.
   */
  resolveNamespaceIdentity(
    ns: string[],
    metaAgentName?: unknown,
  ): { agentId: string | null; parentAgentId: string | null } {
    const key = this.nsKey(ns);
    const explicit = knownOfficeAgentId(metaAgentName);
    if (explicit) {
      this.namespaceAgents.set(key, explicit);
    }

    if (ns.length === 0) {
      return {
        agentId: explicit ?? this.namespaceAgents.get("") ?? this.rootAgentId,
        parentAgentId: null,
      };
    }

    const parentKey = this.nsKey(ns.slice(0, -1));
    const parentAgentId = this.namespaceAgents.get(parentKey) ?? null;
    const agentId = this.namespaceAgents.get(key) ?? null;
    return { agentId, parentAgentId };
  }

  private extractToolCallEvents(
    toolCalls: ToolCallLike[] | undefined,
    ns: string[],
    agentId: string | null,
    parentAgentId: string | null,
  ): UnsequencedRunEvent[] {
    if (!Array.isArray(toolCalls) || toolCalls.length === 0) return [];
    const out: UnsequencedRunEvent[] = [];

    for (let i = 0; i < toolCalls.length; i++) {
      const tc = toolCalls[i];
      if (!tc || typeof tc.name !== "string" || !tc.name) continue;
      const dedupeKey = tc.id ? `${this.nsKey(ns)}:${tc.id}` : `${this.nsKey(ns)}:${tc.name}:${i}`;
      if (this.seenToolCallIds.has(dedupeKey)) continue;
      this.seenToolCallIds.add(dedupeKey);

      if (tc.name === "task") {
        const subagentRaw = tc.args?.subagent_type;
        const toAgentId = knownOfficeAgentId(subagentRaw);
        const taskSummary = safeSnippet(tc.args?.description, this.secrets, 120);
        out.push({
          type: "agent.delegated",
          phaseId: this.phaseId,
          agentId,
          parentAgentId,
          namespace: ns,
          payload: {
            fromAgentId: agentId,
            toAgentId,
            requestedSubagent: typeof subagentRaw === "string" ? safeSnippet(subagentRaw, this.secrets, 40) : null,
            taskSummary: taskSummary || "Delegated subtask",
          },
        });
      } else {
        out.push({
          type: "agent.tool_called",
          phaseId: this.phaseId,
          agentId,
          parentAgentId,
          namespace: ns,
          payload: {
            toolName: tc.name,
            ...safeToolMetadata(tc.name, tc.args, this.secrets),
          },
        });
      }
    }
    return out;
  }

  ingest(rawChunk: unknown): UnsequencedRunEvent[] {
    if (!Array.isArray(rawChunk)) return [];

    let ns: string[];
    let mode: string;
    let data: unknown;

    if (rawChunk.length === 3 && Array.isArray(rawChunk[0]) && typeof rawChunk[1] === "string") {
      ns = sanitizeNamespace(rawChunk[0]);
      mode = rawChunk[1];
      data = rawChunk[2];
    } else if (rawChunk.length === 2 && typeof rawChunk[0] === "string") {
      ns = [];
      mode = rawChunk[0];
      data = rawChunk[1];
    } else {
      return [];
    }

    if (mode === "values") {
      if (ns.length === 0 && data && typeof data === "object") {
        const stateObj = data as { structuredResponse?: PhaseOutput };
        if (stateObj.structuredResponse) {
          this.latestStructuredResponse = stateObj.structuredResponse;
        }
      }
      return [];
    }

    if (mode === "messages") {
      if (!Array.isArray(data) || data.length < 1) return [];
      const [msg, meta] = data as [
        {
          content?: unknown;
          tool_calls?: ToolCallLike[];
          _getType?: () => string;
          constructor?: { name?: string };
        },
        { lc_agent_name?: unknown; langgraph_node?: unknown } | undefined,
      ];
      const { agentId, parentAgentId } = this.resolveNamespaceIdentity(ns, meta?.lc_agent_name);
      const events: UnsequencedRunEvent[] = [];
      const key = this.nsKey(ns);

      if (!this.workingEmittedForNs.has(key)) {
        this.workingEmittedForNs.add(key);
        events.push({
          type: "agent.working",
          phaseId: this.phaseId,
          agentId,
          parentAgentId,
          namespace: ns,
          payload: {
            node: typeof meta?.langgraph_node === "string" ? meta.langgraph_node : "model",
          },
        });
      }

      events.push(...this.extractToolCallEvents(msg?.tool_calls, ns, agentId, parentAgentId));

      const msgType = msg?._getType?.() ?? msg?.constructor?.name ?? "";
      const isAiMsg = msgType === "ai" || msgType.includes("AIMessage");
      const hasNoToolCalls = !Array.isArray(msg?.tool_calls) || msg.tool_calls.length === 0;
      const snippet = safeSnippet(msg?.content, this.secrets, 140);

      if (isAiMsg && snippet && hasNoToolCalls) {
        events.push({
          type: "agent.message",
          phaseId: this.phaseId,
          agentId,
          parentAgentId,
          namespace: ns,
          payload: { preview: snippet },
        });
      }

      return events;
    }

    if (mode === "custom") {
      const { agentId, parentAgentId } = this.resolveNamespaceIdentity(ns);
      if (!data || typeof data !== "object" || Array.isArray(data)) return [];
      const custom = data as Record<string, unknown>;
      const kind = typeof custom.kind === "string" ? custom.kind : "custom";

      if (kind === "office.tests.started") {
        return [
          {
            type: "tests.started",
            phaseId: this.phaseId,
            agentId,
            parentAgentId,
            namespace: ns,
            payload: {
              specCount: typeof custom.specCount === "number" ? custom.specCount : 1,
              testPhase: typeof custom.phase === "string" ? custom.phase : null,
            },
          },
        ];
      }

      if (kind === "office.tests.completed") {
        return [
          {
            type: "tests.completed",
            phaseId: this.phaseId,
            agentId,
            parentAgentId,
            namespace: ns,
            payload: {
              testPhase: typeof custom.phase === "string" ? custom.phase : null,
              executed: Boolean(custom.executed),
              total: typeof custom.total === "number" ? custom.total : 0,
              passed: typeof custom.passed === "number" ? custom.passed : 0,
              failed: typeof custom.failed === "number" ? custom.failed : 0,
            },
          },
        ];
      }

      // Note: artifact.written is also emitted canonically by runner onArtifact; skip duplicate
      // custom artifact event if runner emits it, OR emit safe custom progress for other custom events.
      if (kind === "office.artifact") {
        return [];
      }

      return [
        {
          type: "agent.working",
          phaseId: this.phaseId,
          agentId,
          parentAgentId,
          namespace: ns,
          payload: {
            customKind: safeSnippet(kind, this.secrets, 60),
          },
        },
      ];
    }

    if (mode === "updates") {
      if (!data || typeof data !== "object" || Array.isArray(data)) return [];
      const updatesObj = data as Record<string, unknown>;
      const { agentId, parentAgentId } = this.resolveNamespaceIdentity(ns);
      const events: UnsequencedRunEvent[] = [];
      const key = this.nsKey(ns);

      for (const [nodeName, nodeVal] of Object.entries(updatesObj)) {
        if (ns.length === 0 && nodeVal && typeof nodeVal === "object" && "structuredResponse" in nodeVal) {
          const sr = (nodeVal as { structuredResponse?: PhaseOutput }).structuredResponse;
          if (sr) this.latestStructuredResponse = sr;
        }

        const nodeMsgs =
          nodeVal && typeof nodeVal === "object" && Array.isArray((nodeVal as { messages?: unknown[] }).messages)
            ? ((nodeVal as { messages: Array<{ tool_calls?: ToolCallLike[]; content?: unknown }> }).messages)
            : [];

        for (const m of nodeMsgs) {
          events.push(...this.extractToolCallEvents(m?.tool_calls, ns, agentId, parentAgentId));
        }

        // If a subgraph model_request finished with no tool calls, mark subagent completion once.
        if (
          ns.length > 0 &&
          (nodeName === "model_request" || nodeName === "agent") &&
          nodeMsgs.length > 0
        ) {
          const lastMsg = nodeMsgs[nodeMsgs.length - 1];
          const hasCalls = Array.isArray(lastMsg?.tool_calls) && lastMsg.tool_calls.length > 0;
          if (!hasCalls && !this.completedEmittedForNs.has(key)) {
            this.completedEmittedForNs.add(key);
            events.push({
              type: "agent.completed",
              phaseId: this.phaseId,
              agentId,
              parentAgentId,
              namespace: ns,
              payload: {
                summary: safeSnippet(lastMsg?.content, this.secrets, 140) || "Completed task",
              },
            });
          }
        }

        // If an unknown namespace emits updates without messages, still emit a safe working update with agentId: null.
        if (!this.workingEmittedForNs.has(key)) {
          this.workingEmittedForNs.add(key);
          events.push({
            type: "agent.working",
            phaseId: this.phaseId,
            agentId,
            parentAgentId,
            namespace: ns,
            payload: { node: safeSnippet(nodeName, this.secrets, 60) },
          });
        }
      }

      return events;
    }

    return [];
  }
}
