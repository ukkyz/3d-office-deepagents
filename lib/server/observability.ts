// Phase 7: observability — LangSmith tracing toggle (off by default) and
// structured correlated JSON logging with automatic secret redaction.
import type { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { LangChainTracer } from "@langchain/core/tracers/tracer_langchain";
import { Client } from "langsmith";
import { redactSecrets } from "./redact";

export type LangSmithStatus = {
  enabled: boolean;
  configured: boolean;
  project: string | null;
};

export function langsmithStatus(env: Record<string, string | undefined> = process.env): LangSmithStatus {
  const raw = (env.LANGSMITH_TRACING ?? "").trim().toLowerCase();
  const enabled = raw === "true" || raw === "1";
  const hasKey = Boolean(env.LANGSMITH_API_KEY?.trim());
  const project = enabled ? env.LANGSMITH_PROJECT?.trim() || "3d-office-deepagents" : null;
  return {
    enabled,
    configured: enabled && hasKey,
    project,
  };
}

export function observabilitySecrets(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const key of ["LANGSMITH_API_KEY", "LANGCHAIN_API_KEY"]) {
    const val = env[key]?.trim();
    if (val && val.length >= 4) out.push(val);
  }
  return out;
}

/**
 * Returns LangChain callbacks for LangSmith when `LANGSMITH_TRACING=true` and
 * `LANGSMITH_API_KEY` is set. Returns an empty array when off. Never leaks the
 * key into metadata, errors, logs, or persisted run artifacts.
 */
export function createLangSmithCallbacks(
  env: Record<string, string | undefined> = process.env,
  metadata: Record<string, unknown> = {},
): BaseCallbackHandler[] {
  const status = langsmithStatus(env);
  if (!status.enabled || !status.configured) return [];

  const apiKey = env.LANGSMITH_API_KEY!.trim();
  const client = new Client({
    apiKey,
    ...(env.LANGSMITH_ENDPOINT?.trim() ? { apiUrl: env.LANGSMITH_ENDPOINT.trim() } : {}),
    autoBatchTracing: false,
  });
  const tracer = new LangChainTracer({
    projectName: status.project ?? "3d-office-deepagents",
    client: client as never,
    metadata,
  });
  return [tracer];
}

export type StructuredLogContext = {
  runId?: string;
  gateId?: string;
  phaseId?: string;
  budget?: Record<string, unknown>;
  [key: string]: unknown;
};

export function formatStructuredLog(
  level: "info" | "warn" | "error",
  msg: string,
  context: StructuredLogContext = {},
  secrets: string[] = [],
): string {
  const allSecrets = [...new Set([...secrets, ...observabilitySecrets()])];
  const payload = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...context,
  };
  return redactSecrets(JSON.stringify(payload), allSecrets);
}

export function structuredLog(
  level: "info" | "warn" | "error",
  msg: string,
  context: StructuredLogContext = {},
  secrets: string[] = [],
): void {
  const line = formatStructuredLog(level, msg, context, secrets);
  // Emit structured JSON logs on stderr so CLI `--json` stdout remains clean.
  console.error(line);
}
