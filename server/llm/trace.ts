// Persists one outbound model call. Tracing must never break the call it observes.
import { openDb } from "../db/client.js";
import { recordTrace, type TraceInput } from "../db/repository.js";

export async function traceAiCall(trace: TraceInput): Promise<void> {
  try {
    await recordTrace(await openDb(), trace);
  } catch (err) {
    console.warn("[trace]", err instanceof Error ? err.message : String(err));
  }
}