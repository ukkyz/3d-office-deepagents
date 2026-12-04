// Phase 7: run-scoped budget accountant (model calls, tool calls, wall-clock,
// tokens & estimated cost). Enforced in one place and threaded through the
// DeepAgents/LangGraph callbacks.
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import { RunBudgetSchema, RunUsageSchema, type RunBudget, type RunUsage } from "./schemas";

export class BudgetExhaustedError extends Error {
  readonly code = "BUDGET_EXHAUSTED";
  readonly metric: string;
  constructor(metric: string, message: string) {
    super(message);
    this.name = "BudgetExhaustedError";
    this.metric = metric;
  }
}

export class RunCancelledError extends Error {
  readonly code = "RUN_CANCELLED";
  constructor(message = "Run cancelled by operator") {
    super(message);
    this.name = "RunCancelledError";
  }
}

// Conservative default blended token price ($ per 1M tokens) when model-specific
// pricing is unknown.
const DEFAULT_INPUT_USD_PER_1M = 1.0;
const DEFAULT_OUTPUT_USD_PER_1M = 3.0;

export function defaultRunBudget(
  override?: Partial<RunBudget>,
  env: Record<string, string | undefined> = process.env,
): RunBudget {
  const envNum = (key: string): number | undefined => {
    const raw = env[key]?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  return RunBudgetSchema.parse({
    maxModelCalls: override?.maxModelCalls ?? envNum("DEEPAGENTS_RUN_MAX_MODEL_CALLS") ?? 100,
    maxToolCalls: override?.maxToolCalls ?? envNum("DEEPAGENTS_RUN_MAX_TOOL_CALLS") ?? 200,
    maxWallClockMs: override?.maxWallClockMs ?? envNum("DEEPAGENTS_RUN_MAX_WALL_CLOCK_MS") ?? 900_000,
    maxTokens: override?.maxTokens ?? envNum("DEEPAGENTS_RUN_MAX_TOKENS") ?? 1_000_000,
    maxCostUsd: override?.maxCostUsd ?? envNum("DEEPAGENTS_RUN_MAX_COST_USD") ?? 10,
  });
}

function extractTokensFromOutput(output: unknown): { prompt: number; completion: number; total: number } {
  const llmOut = output as {
    llmOutput?: { tokenUsage?: Record<string, number>; usage?: Record<string, number> };
    generations?: { message?: { usage_metadata?: Record<string, number> } }[][];
  } | null;

  let prompt = 0;
  let completion = 0;
  let total = 0;

  const usage = llmOut?.llmOutput?.tokenUsage ?? llmOut?.llmOutput?.usage;
  if (usage) {
    prompt = Number(usage.promptTokens ?? usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
    completion = Number(usage.completionTokens ?? usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
    total = Number(usage.totalTokens ?? usage.total_tokens ?? prompt + completion) || 0;
  }

  if (total === 0 && Array.isArray(llmOut?.generations)) {
    for (const group of llmOut.generations) {
      for (const gen of group ?? []) {
        const meta = gen?.message?.usage_metadata;
        if (!meta) continue;
        const p = Number(meta.input_tokens ?? meta.prompt_tokens ?? 0) || 0;
        const c = Number(meta.output_tokens ?? meta.completion_tokens ?? 0) || 0;
        const t = Number(meta.total_tokens ?? p + c) || 0;
        prompt += p;
        completion += c;
        total += t;
      }
    }
  }

  return { prompt, completion, total: total || prompt + completion };
}

class BudgetCallbackHandler extends BaseCallbackHandler {
  name = "run_budget_accountant";
  private readonly accountant: RunBudgetAccountant;

  constructor(accountant: RunBudgetAccountant) {
    super();
    this.accountant = accountant;
  }

  override handleLLMStart(): void {
    this.accountant.beforeModelCall();
  }

  override handleLLMEnd(output: unknown): void {
    const tokens = extractTokensFromOutput(output);
    this.accountant.recordTokens(tokens.prompt, tokens.completion, tokens.total);
  }

  override handleToolStart(): void {
    this.accountant.beforeToolCall();
  }
}

export class RunBudgetAccountant {
  readonly budget: RunBudget;
  private readonly startedAtMs: number;
  private readonly signal?: AbortSignal;
  private readonly onExhausted?: (err: BudgetExhaustedError, usage: RunUsage) => void;
  private usage: RunUsage;
  private readonly handler: BudgetCallbackHandler;
  private exhaustedError: BudgetExhaustedError | null = null;

  constructor(options: {
    budget?: Partial<RunBudget>;
    initialUsage?: Partial<RunUsage>;
    startedAtMs?: number;
    signal?: AbortSignal;
    onExhausted?: (err: BudgetExhaustedError, usage: RunUsage) => void;
  } = {}) {
    this.budget = defaultRunBudget(options.budget);
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.signal = options.signal;
    this.onExhausted = options.onExhausted;
    this.usage = RunUsageSchema.parse(options.initialUsage ?? {});
    this.handler = new BudgetCallbackHandler(this);
  }

  callbackHandler(): BaseCallbackHandler {
    return this.handler;
  }

  snapshot(): RunUsage {
    return {
      ...this.usage,
      elapsedMs: Math.max(this.usage.elapsedMs, Date.now() - this.startedAtMs),
    };
  }

  private checkCancellationAndWallClock(): void {
    if (this.signal?.aborted) {
      throw new RunCancelledError(
        this.signal.reason instanceof Error ? this.signal.reason.message : "Run cancelled",
      );
    }
    const elapsed = Date.now() - this.startedAtMs;
    this.usage.elapsedMs = elapsed;
    if (elapsed > this.budget.maxWallClockMs) {
      this.fail("maxWallClockMs", `Wall-clock budget exhausted (${elapsed} ms > ${this.budget.maxWallClockMs} ms)`);
    }
  }

  exhausted(): BudgetExhaustedError | null {
    return this.exhaustedError;
  }

  private fail(metric: string, message: string): never {
    if (!this.exhaustedError) {
      const err = new BudgetExhaustedError(metric, message);
      this.exhaustedError = err;
      this.onExhausted?.(err, this.snapshot());
    }
    throw this.exhaustedError;
  }

  assertWithinBudget(): void {
    if (this.exhaustedError) throw this.exhaustedError;
    this.checkCancellationAndWallClock();
    if (this.usage.modelCalls > this.budget.maxModelCalls) {
      this.fail("maxModelCalls", `Model call budget exhausted (${this.usage.modelCalls}/${this.budget.maxModelCalls})`);
    }
    if (this.usage.toolCalls > this.budget.maxToolCalls) {
      this.fail("maxToolCalls", `Tool call budget exhausted (${this.usage.toolCalls}/${this.budget.maxToolCalls})`);
    }
    if (this.usage.tokens > this.budget.maxTokens) {
      this.fail("maxTokens", `Token budget exhausted (${this.usage.tokens}/${this.budget.maxTokens})`);
    }
    if (this.usage.estimatedCostUsd > this.budget.maxCostUsd) {
      this.fail(
        "maxCostUsd",
        `Cost budget exhausted ($${this.usage.estimatedCostUsd.toFixed(4)} > $${this.budget.maxCostUsd.toFixed(4)})`,
      );
    }
  }

  beforeModelCall(): void {
    this.checkCancellationAndWallClock();
    if (this.usage.modelCalls + 1 > this.budget.maxModelCalls) {
      this.fail(
        "maxModelCalls",
        `Model call budget exhausted (${this.usage.modelCalls}/${this.budget.maxModelCalls})`,
      );
    }
    if (this.usage.tokens >= this.budget.maxTokens) {
      this.fail("maxTokens", `Token budget exhausted (${this.usage.tokens}/${this.budget.maxTokens})`);
    }
    this.usage.modelCalls += 1;
  }

  beforeToolCall(): void {
    this.checkCancellationAndWallClock();
    if (this.usage.toolCalls + 1 > this.budget.maxToolCalls) {
      this.fail(
        "maxToolCalls",
        `Tool call budget exhausted (${this.usage.toolCalls}/${this.budget.maxToolCalls})`,
      );
    }
    this.usage.toolCalls += 1;
  }

  recordTokens(promptTokens: number, completionTokens: number, totalTokens?: number): void {
    const p = Math.max(0, promptTokens);
    const c = Math.max(0, completionTokens);
    const t = Math.max(0, totalTokens ?? p + c);
    this.usage.promptTokens += p;
    this.usage.completionTokens += c;
    this.usage.tokens += t;
    const deltaCost = (p * DEFAULT_INPUT_USD_PER_1M + c * DEFAULT_OUTPUT_USD_PER_1M) / 1_000_000;
    this.usage.estimatedCostUsd = Number((this.usage.estimatedCostUsd + deltaCost).toFixed(6));
    this.assertWithinBudget();
  }
}
