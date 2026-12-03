// Connection test for one binding: one short completion plus a bindTools round trip.
// Deepagents needs tool-calling models, so a model that answers but cannot call tools
// is reported as ok with toolCalling:false.
import { tool } from "@langchain/core/tools";
import { z } from "zod";
import type { Binding } from "../config/store.js";
import { buildModel } from "./factory.js";
import { defaultKeyEnv } from "./registry.js";
import type { Env } from "./registry.js";

export type ProbeResult = {
  ok: boolean;
  provider: string;
  model: string;
  configured: boolean;
  toolCalling: boolean;
  latencyMs: number;
  error?: string;
};

const ping = tool(async () => "pong", {
  name: "ping",
  description: "Return pong. Call this once to confirm tool calling works.",
  schema: z.object({ note: z.string().optional() }),
});

const DEFAULT_TIMEOUT_MS = 30_000;

function scrub(message: string, apiKey: string | undefined): string {
  if (!apiKey) return message;
  return message.split(apiKey).join("[redacted]");
}

export async function probeBinding(
  binding: Binding,
  options: { env?: Env; timeoutMs?: number } = {},
): Promise<ProbeResult> {
  const env = options.env ?? process.env;
  const apiKeyEnv = binding.apiKeyEnv ?? defaultKeyEnv(binding.provider);
  const apiKey = (env[apiKeyEnv] ?? "").trim() || undefined;
  const base: ProbeResult = {
    ok: false,
    provider: binding.provider,
    model: binding.model,
    configured: Boolean(apiKey),
    toolCalling: false,
    latencyMs: 0,
  };
  if (!apiKey) return { ...base, error: `${apiKeyEnv} is not set — export the key on the server and retry` };

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const started = Date.now();
  try {
    const model = await buildModel(binding, { apiKey });
    if (!model.bindTools) throw new Error("this model cannot bind tools — deepagents needs tool calling");
    const toolModel = model.bindTools([ping]);
    const answer = await Promise.race([
      toolModel.invoke([{ role: "user", content: "Call the ping tool once, then reply with the word pong." }]),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
    const latencyMs = Date.now() - started;
    const calls = (answer as { tool_calls?: unknown[] } | undefined)?.tool_calls;
    return { ...base, ok: true, latencyMs, toolCalling: Array.isArray(calls) && calls.length > 0 };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...base, latencyMs: Date.now() - started, error: scrub(message, apiKey) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
