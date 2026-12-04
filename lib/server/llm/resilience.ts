// Model resilience — bounded retries with backoff, per-agent fallback switching
// (recorded in traces and live stream), provider circuit breakers, sanitized
// errors, DeepAgents 1.17.1 model identity delegation, and chunk streaming.
import { BaseChatModel, type BaseChatModelCallOptions } from "@langchain/core/language_models/chat_models";
import type { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { AIMessage, AIMessageChunk, type BaseMessage } from "@langchain/core/messages";
import { ChatGenerationChunk, type ChatResult } from "@langchain/core/outputs";
import { RunnableLambda } from "@langchain/core/runnables";
import { redactSecrets } from "../redact";

export type CircuitState = "closed" | "open" | "half-open";

export type CircuitEntry = {
  providerKey: string;
  provider: string;
  state: CircuitState;
  failures: number;
  successes: number;
  lastError: string | null;
  openedAt: string | null;
  openedAtMs: number | null;
};

export type CircuitHealthSnapshot = {
  providerKey: string;
  provider: string;
  state: CircuitState;
  failures: number;
  lastError: string | null;
  openedAt: string | null;
};

export class CircuitBreakerRegistry {
  private readonly circuits = new Map<string, CircuitEntry>();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(options: { failureThreshold?: number; cooldownMs?: number } = {}) {
    this.failureThreshold = options.failureThreshold ?? (Number(process.env.DEEPAGENTS_CIRCUIT_THRESHOLD) || 3);
    this.cooldownMs = options.cooldownMs ?? (Number(process.env.DEEPAGENTS_CIRCUIT_COOLDOWN_MS) || 30_000);
  }

  private getOrCreate(providerKey: string, provider: string): CircuitEntry {
    let entry = this.circuits.get(providerKey);
    if (!entry) {
      entry = {
        providerKey,
        provider,
        state: "closed",
        failures: 0,
        successes: 0,
        lastError: null,
        openedAt: null,
        openedAtMs: null,
      };
      this.circuits.set(providerKey, entry);
    }
    return entry;
  }

  canExecute(providerKey: string, provider: string, nowMs = Date.now()): { allowed: boolean; state: CircuitState } {
    const entry = this.getOrCreate(providerKey, provider);
    if (entry.state === "closed") return { allowed: true, state: "closed" };
    if (entry.state === "open") {
      if (entry.openedAtMs !== null && nowMs - entry.openedAtMs >= this.cooldownMs) {
        entry.state = "half-open";
        return { allowed: true, state: "half-open" };
      }
      return { allowed: false, state: "open" };
    }
    return { allowed: true, state: "half-open" };
  }

  recordSuccess(providerKey: string, provider: string): void {
    const entry = this.getOrCreate(providerKey, provider);
    entry.state = "closed";
    entry.failures = 0;
    entry.successes += 1;
    entry.lastError = null;
    entry.openedAt = null;
    entry.openedAtMs = null;
  }

  recordFailure(providerKey: string, provider: string, error: string, nowMs = Date.now()): CircuitEntry {
    const entry = this.getOrCreate(providerKey, provider);
    entry.failures += 1;
    entry.lastError = error;
    if (entry.failures >= this.failureThreshold || entry.state === "half-open") {
      entry.state = "open";
      entry.openedAtMs = nowMs;
      entry.openedAt = new Date(nowMs).toISOString();
    }
    return { ...entry };
  }

  snapshot(nowMs = Date.now()): CircuitHealthSnapshot[] {
    const list: CircuitHealthSnapshot[] = [];
    for (const entry of this.circuits.values()) {
      let state = entry.state;
      if (state === "open" && entry.openedAtMs !== null && nowMs - entry.openedAtMs >= this.cooldownMs) {
        state = "half-open";
      }
      list.push({
        providerKey: entry.providerKey,
        provider: entry.provider,
        state,
        failures: entry.failures,
        lastError: entry.lastError,
        openedAt: entry.openedAt,
      });
    }
    return list;
  }

  clear(): void {
    this.circuits.clear();
  }
}

export const globalCircuitBreakers = new CircuitBreakerRegistry();

export function resetCircuitBreakers(): void {
  globalCircuitBreakers.clear();
}

export function sanitizeProviderError(err: unknown, secrets: string[] = []): string {
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || "Provider request failed";
  const withoutPayload = firstLine.replace(/\s+response=\{.*$/i, "").slice(0, 400);
  return redactSecrets(withoutPayload, secrets);
}

export type FallbackSwitchEvent = {
  agentId: string;
  from: string;
  to: string;
  reason: string;
};

export type RunnableTarget = {
  invoke: (input: unknown, options?: unknown) => Promise<unknown>;
  stream?: (input: unknown, options?: unknown) => Promise<AsyncIterable<unknown>>;
  bindTools?: (tools: unknown, kwargs?: unknown) => unknown;
  withStructuredOutput?: (schema: unknown, config?: unknown) => unknown;
  getName?: () => string;
  modelName?: string;
  model_name?: string;
  model?: string;
  _defaultConfig?: Record<string, unknown>;
  profile?: Record<string, unknown>;
  bound?: unknown;
};

export type ResilientModelOptions = {
  agentId: string;
  primaryLabel: string;
  primaryProvider: string;
  primaryKey: string;
  primary: RunnableTarget;
  /** Original unbound primary model so DeepAgents can inspect class & model metadata even after bindTools. */
  identityTarget?: RunnableTarget;
  fallbackLabel?: string | null;
  fallbackProvider?: string | null;
  fallbackKey?: string | null;
  fallback?: RunnableTarget | null;
  maxRetries?: number;
  baseDelayMs?: number;
  secrets?: string[];
  circuitBreakers?: CircuitBreakerRegistry;
  onFallbackSwitch?: (event: FallbackSwitchEvent) => void;
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortOrBudget(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  const code = (err as { code?: string }).code;
  return (
    name === "BudgetExhaustedError" ||
    name === "RunCancelledError" ||
    name === "PhaseTimeoutError" ||
    name === "AbortError" ||
    code === "BUDGET_EXHAUSTED" ||
    code === "RUN_CANCELLED"
  );
}

function unwrapIdentityTarget(target: RunnableTarget | undefined): RunnableTarget | undefined {
  let cur: unknown = target;
  for (let i = 0; i < 4 && cur && typeof cur === "object"; i++) {
    const candidate = cur as RunnableTarget;
    if (
      candidate.modelName !== undefined ||
      candidate.model_name !== undefined ||
      typeof candidate.model === "string"
    ) {
      return candidate;
    }
    if (candidate.bound && typeof candidate.bound === "object") {
      cur = candidate.bound;
      continue;
    }
    break;
  }
  return target;
}

/**
 * Wraps a primary model (and optional fallback model) with bounded backoff
 * retries, circuit-breaker checks, traceable fallback switching, and native
 * DeepAgents model-identity delegation.
 */
export class ResilientChatModel extends BaseChatModel {
  private readonly cfg: ResilientModelOptions;
  private readonly identity: RunnableTarget | undefined;

  constructor(cfg: ResilientModelOptions) {
    super({});
    this.cfg = cfg;
    this.identity = unwrapIdentityTarget(cfg.identityTarget ?? cfg.primary);
  }

  _llmType(): string {
    return `resilient(${this.cfg?.primaryLabel ?? "model"})`;
  }

  /** Delegates class/model identity so DeepAgents 1.17.1 resolves native harness profiles & middleware. */
  override getName(): string {
    const delegated = this.identity?.getName?.();
    if (delegated && delegated !== "RunnableBinding" && delegated !== "RunnableSequence") {
      return delegated;
    }
    return super.getName();
  }

  get modelName(): string | undefined {
    return (
      this.identity?.modelName ??
      this.identity?.model_name ??
      (typeof this.identity?.model === "string" ? this.identity.model : undefined)
    );
  }

  get model_name(): string | undefined {
    return this.modelName;
  }

  get model(): string | undefined {
    return this.modelName;
  }

  get _defaultConfig(): Record<string, unknown> | undefined {
    return this.identity?._defaultConfig;
  }

  override get profile(): Record<string, unknown> {
    return this.identity?.profile ?? {};
  }

  private async invokeTargetWithRetry(
    target: RunnableTarget,
    messages: BaseMessage[],
    options: BaseChatModelCallOptions,
    providerKey: string,
    provider: string,
    breakers: CircuitBreakerRegistry,
  ): Promise<unknown> {
    const check = breakers.canExecute(providerKey, provider);
    if (!check.allowed) {
      throw new Error(`Circuit open for ${providerKey}`);
    }

    const retries = Math.max(0, this.cfg.maxRetries ?? 1);
    const baseDelay = this.cfg.baseDelayMs ?? 50;
    let lastErr: unknown;

    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) {
        const delay = Math.min(2000, baseDelay * 2 ** (attempt - 1));
        await sleep(delay);
      }
      try {
        const res = await target.invoke(messages, options);
        breakers.recordSuccess(providerKey, provider);
        return res;
      } catch (err) {
        if (isAbortOrBudget(err)) throw err;
        lastErr = err;
        breakers.recordFailure(providerKey, provider, sanitizeProviderError(err, this.cfg.secrets));
      }
    }
    throw lastErr;
  }

  async _generate(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    _runManager?: CallbackManagerForLLMRun,
  ): Promise<ChatResult> {
    const breakers = this.cfg.circuitBreakers ?? globalCircuitBreakers;
    const secrets = this.cfg.secrets ?? [];
    let primaryErr: unknown = null;

    try {
      const answer = await this.invokeTargetWithRetry(
        this.cfg.primary,
        messages,
        options,
        this.cfg.primaryKey,
        this.cfg.primaryProvider,
        breakers,
      );
      return toChatResult(answer);
    } catch (err) {
      if (isAbortOrBudget(err)) throw err;
      primaryErr = err;
    }

    const reason = sanitizeProviderError(primaryErr, secrets);
    if (this.cfg.fallback && this.cfg.fallbackLabel) {
      this.cfg.onFallbackSwitch?.({
        agentId: this.cfg.agentId,
        from: this.cfg.primaryLabel,
        to: this.cfg.fallbackLabel,
        reason,
      });
      try {
        const fbAnswer = await this.invokeTargetWithRetry(
          this.cfg.fallback,
          messages,
          options,
          this.cfg.fallbackKey ?? this.cfg.fallbackLabel,
          this.cfg.fallbackProvider ?? "fallback",
          breakers,
        );
        return toChatResult(fbAnswer);
      } catch (fbErr) {
        if (isAbortOrBudget(fbErr)) throw fbErr;
        throw new Error(
          `Primary (${this.cfg.primaryLabel}) failed (${reason}); fallback (${this.cfg.fallbackLabel}) failed (${sanitizeProviderError(fbErr, secrets)})`,
        );
      }
    }

    throw new Error(`Model ${this.cfg.primaryLabel} failed: ${reason}`);
  }

  override async *_streamResponseChunks(
    messages: BaseMessage[],
    options: this["ParsedCallOptions"],
    runManager?: CallbackManagerForLLMRun,
  ): AsyncGenerator<ChatGenerationChunk> {
    // Delegate through _generate so retry, circuit-breaker, fallback switching,
    // and token-budget accounting apply identically to streamed runs.
    const result = await this._generate(messages, options, runManager);
    for (const gen of result.generations) {
      const msg = gen.message as AIMessage;
      const chunkMsg = new AIMessageChunk({
        content: msg.content,
        additional_kwargs: msg.additional_kwargs,
        response_metadata: msg.response_metadata,
        tool_calls: msg.tool_calls,
        invalid_tool_calls: msg.invalid_tool_calls,
        usage_metadata: msg.usage_metadata,
        id: msg.id,
      });
      const text = typeof msg.content === "string" ? msg.content : "";
      const genChunk = new ChatGenerationChunk({
        text,
        message: chunkMsg,
        generationInfo: gen.generationInfo,
      });
      if (text) {
        await runManager?.handleLLMNewToken(text);
      }
      yield genChunk;
    }
  }

  override bindTools(
    tools: Parameters<NonNullable<BaseChatModel["bindTools"]>>[0],
    kwargs?: Record<string, unknown>,
  ): this {
    const boundPrimary = this.cfg.primary.bindTools
      ? (this.cfg.primary.bindTools(tools, kwargs) as RunnableTarget)
      : this.cfg.primary;
    const boundFallback =
      this.cfg.fallback && this.cfg.fallback.bindTools
        ? (this.cfg.fallback.bindTools(tools, kwargs) as RunnableTarget)
        : this.cfg.fallback;

    if (boundPrimary === this.cfg.primary && boundFallback === this.cfg.fallback) {
      return this;
    }
    return new ResilientChatModel({
      ...this.cfg,
      primary: boundPrimary,
      identityTarget: this.identity ?? this.cfg.primary,
      fallback: boundFallback,
    }) as this;
  }

  override withStructuredOutput(
    schema: Parameters<BaseChatModel["withStructuredOutput"]>[0],
    config?: { includeRaw?: boolean; name?: string; method?: string; [key: string]: unknown },
  ): ReturnType<BaseChatModel["withStructuredOutput"]> {
    const primaryStruct = this.cfg.primary.withStructuredOutput
      ? (this.cfg.primary.withStructuredOutput(schema, config) as RunnableTarget)
      : null;
    if (primaryStruct === this.cfg.primary) {
      return this as unknown as ReturnType<BaseChatModel["withStructuredOutput"]>;
    }
    const fallbackStruct =
      this.cfg.fallback && this.cfg.fallback.withStructuredOutput
        ? (this.cfg.fallback.withStructuredOutput(schema, config) as RunnableTarget)
        : null;

    if (primaryStruct) {
      return RunnableLambda.from(async (input: unknown) => {
        const breakers = this.cfg.circuitBreakers ?? globalCircuitBreakers;
        try {
          const out = await primaryStruct.invoke(input);
          breakers.recordSuccess(this.cfg.primaryKey, this.cfg.primaryProvider);
          return out as Record<string, unknown>;
        } catch (err) {
          if (isAbortOrBudget(err)) throw err;
          const reason = sanitizeProviderError(err, this.cfg.secrets);
          breakers.recordFailure(this.cfg.primaryKey, this.cfg.primaryProvider, reason);
          if (fallbackStruct && this.cfg.fallbackLabel) {
            this.cfg.onFallbackSwitch?.({
              agentId: this.cfg.agentId,
              from: this.cfg.primaryLabel,
              to: this.cfg.fallbackLabel,
              reason,
            });
            return (await fallbackStruct.invoke(input)) as Record<string, unknown>;
          }
          throw new Error(`Model ${this.cfg.primaryLabel} failed: ${reason}`);
        }
      }) as unknown as ReturnType<BaseChatModel["withStructuredOutput"]>;
    }
    return super.withStructuredOutput(schema, config as Parameters<BaseChatModel["withStructuredOutput"]>[1]);
  }
}

function toChatResult(answer: unknown): ChatResult {
  if (answer && typeof answer === "object" && "generations" in answer) {
    return answer as ChatResult;
  }
  const msg =
    answer instanceof AIMessage
      ? answer
      : new AIMessage(
          typeof answer === "string"
            ? answer
            : {
                content:
                  typeof (answer as { content?: unknown })?.content === "string"
                    ? (answer as { content: string }).content
                    : JSON.stringify((answer as { content?: unknown })?.content ?? answer ?? ""),
                ...((answer as { tool_calls?: unknown[] })?.tool_calls
                  ? { tool_calls: (answer as { tool_calls: AIMessage["tool_calls"] }).tool_calls }
                  : {}),
              },
        );
  const text = typeof msg.content === "string" ? msg.content : JSON.stringify(msg.content);
  const usage = msg.usage_metadata;
  return {
    generations: [{ text, message: msg }],
    ...(usage
      ? {
          llmOutput: {
            tokenUsage: {
              promptTokens: usage.input_tokens,
              completionTokens: usage.output_tokens,
              totalTokens: usage.total_tokens,
            },
          },
        }
      : {}),
  };
}
