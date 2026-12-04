# DeepAgents.js integration improvement plan

**Status:** Phases 8 & 9 implemented; Phases 10–12 remain proposed future work. **Review date:** 2026-12-04.  
**Goal:** Allow each of the office's 20 agents to use an independently configured AI model, including custom endpoints and different providers, while retaining the existing DeepAgents hierarchy and safety controls, and stream real DeepAgents execution into the 3D office while keeping scripted mode intact.

## 1. Repository assessment

This is an integration improvement, not a greenfield integration:

- `lib/office/sim/org.js` defines the 20-agent, three-tier organization. `lib/server/agents/graph.ts` builds an Aria root agent, compiled lead subagents and declarative specialist subagents with `createDeepAgent`.
- `lib/server/llm/registry.ts` resolves bindings in **agent → tier → global default → `DEEPAGENTS_MODEL`** precedence. `config/store.ts` validates them and stores them in SQLite; `lib/office/view/ai.js` and `/api/config` provide configuration interfaces.
- `lib/server/llm/providers.ts` lists six provider types: OpenAI, OpenAI-compatible, Anthropic, Google, Ollama and custom. The compatible and custom adapters use `ChatOpenAI`; native providers use LangChain's `initChatModel`. A custom endpoint must implement the supported OpenAI-compatible protocol; this is not a general adapter for arbitrary APIs.
- `lib/server/llm/probe.ts` tests completion and tool calling. The runtime also has fallbacks, circuit breakers, budgets, artifact tools, and QA-only test execution.
- `lib/server/agents/run-graph.ts` implements phase gates with LangGraph interrupts and an in-memory checkpointer by default. Run files support phase-boundary replay after restart; this is not the same as durable in-flight agent state.
- `lib/server/agents/phases.ts` invokes the graph rather than streaming it. The 3D office currently has no live DeepAgents event driver.

The repo declares `deepagents ^1.17.1` and LangChain dependencies in `package.json`; the lockfile resolves DeepAgents 1.17.1. `@langchain/anthropic`, `@langchain/google-genai` and `@langchain/ollama` are not declared or present in the lockfile, even though the native adapters attempt to load them. Consequently, native bindings for these providers need their packages installed before use. `@langchain/langgraph-checkpoint` and `langsmith` are present transitively in the lockfile, not direct dependencies.

DeepAgents itself installs default middleware, including summarization, filesystem and subagent middleware; the application does **not** explicitly configure their policies or thresholds. The default general-purpose subagent may also offer a delegation path outside the office roster. Verify actual behavior against the locked package and model wrapper before making organization-fidelity guarantees.

### Highest-priority gaps

1. **Provider reliability:** Native provider packages and provider-specific initialization are not consistently available; configured status currently assumes an environment-variable key even where credentials work differently, such as local models or AWS roles.
2. **Independent configuration:** Agent-level bindings exist, but the panel exposes only basic fields. An operator needs clear endpoint, authentication, fallback, capability and validation feedback for every agent.
3. **Secret and network safety:** Binding `headers` accepts arbitrary string values, so secrets supplied there can be persisted or exposed through configuration paths. User-supplied endpoints also require an explicit server-side network policy. The current model-cache key uses only key length and last four characters, which can collide across different secrets.
4. **DeepAgents policy:** Agent filesystem permissions and delegation restrictions are not explicitly configured. `ResilientChatModel` can obscure provider identity used by upstream harness/profile detection.
5. **Recovery and visibility:** `MemorySaver` and phase replay do not preserve in-flight agent execution across process restart; no live stream connects real agent activity to the 3D office.
6. **Capability awareness:** A completion/tool probe does not prove structured output, streaming, context capacity, or reliable use by every role.

## 2. Target architecture and invariants

Keep the existing organization and gated runner; add well-tested provider adapters around them.

```text
AI Providers UI / config API
        ↓ validates binding and stores non-secret references
Agent → tier → global → environment resolution
        ↓
Provider adapter → credential resolver → model instance → resilience wrapper
        ↓
DeepAgents: Aria → lead agents → specialists → approved tools/backends
        ↓                                ↓
Gated run + durable checkpoints      normalized progress events → SSE → 3D office
```

- Each agent can select its own provider, model, endpoint, authentication reference and runtime parameters; the hierarchy in `org.js` remains the single source of truth.
- Separate **OpenAI-compatible endpoint support** from **native SDK adapters**. A provider with a different protocol requires an explicit adapter, not just a URL.
- Do not expose raw credentials to the browser, config exports, audit records, traces, errors or artifacts. Resolve secret references only on the server.
- Keep scripted office mode and existing APIs working. Live mode and new persistence are opt-in until verified.
- Preserve behavior for existing six provider IDs and existing configs; document any required migration.

## 3. Phased implementation

### Phase 8 — Provider and agent foundation (P0)

**8.1 Provider adapters and configuration.** Update `providers.ts`, `factory.ts`, `registry.ts`, and `config/store.ts`:

- Add and lock the missing native Anthropic, Google and Ollama packages; test production builds as well as dynamic imports. Make other SDKs explicit dependencies or document and test the optional-package installation path.
- Introduce a provider adapter contract covering input validation, model construction, credential requirements, endpoint mapping, capabilities and sanitized errors. Map parameters per SDK rather than assuming all accept the same `baseUrl`, headers or token fields.
- Prioritize the existing six provider IDs, then add Azure OpenAI and Bedrock with their own endpoint/deployment/version and AWS region/credential handling. Add compatible presets such as OpenRouter, Together, Fireworks, Cerebras and Perplexity only after their endpoint and tool behavior are tested. Additional native adapters such as Cohere, Mistral, xAI, DeepSeek and Groq can follow the same contract. Confirm package versions and supported constructor fields against the lockfile before shipping.
- For each agent accept a provider, model, optional endpoint and non-secret credential reference; keep `temperature`, `maxTokens`, fallback and relevant provider-specific options. Validate unsupported combinations rather than silently ignoring fields. Ensure defaults are applied server-side, not only in the UI.
- Model credential readiness per adapter: allow keyless local endpoints when explicitly configured and AWS's normal credential chain for Bedrock. Never claim a provider is ready solely because a named variable exists.
- Replace the weak model-cache fingerprint with a collision-resistant, non-reversible in-process key or invalidate on credential change; do not log key material. Verify two credentials with the same length and suffix cannot share a client.

**8.2 Configuration security.** Audit `headers`, config export, DB/audit storage, probe output and trace redaction. Reject secret-bearing literal headers or replace them with server-side secret references; provide a migration for existing configurations. Restrict who may edit/test endpoints. Enforce an outbound URL policy, including redirect and DNS-resolution checks against SSRF and metadata/private-network addresses; explicitly allow local or private endpoints only through operator-controlled deployment policy. Enforce TLS for remote endpoints, timeouts and response size limits. Redact provider errors and test headers as well as API keys.

**8.3 DeepAgents policy.** In `graph.ts`, test the locked DeepAgents version's defaults and configure filesystem permissions for each tier where appropriate. Keep `FilesystemBackend` rooted at the run workspace and separately enforce path checks on custom artifact tools; permissions on built-in filesystem tools do not automatically cover custom tools. Verify that only designated agents get `run_tests`. Test whether harness profiles work through `ResilientChatModel`; disable the general-purpose subagent if supported and verified, without assuming identity delegation alone is sufficient. Preserve default summarization unless tests justify a specific threshold or replacement; do not add duplicate middleware blindly.

**8.4 Operator experience.** Extend `lib/office/view/ai.js` and config API with per-agent endpoint, authentication reference, advanced options and fallback; display effective binding, inheritance source and actionable probe errors. Do not erase advanced fields when editing basic fields. Add examples in `.env.example` and `config/agents.example.json` without secrets.

**Acceptance:** All 20 IDs can be independently assigned a supported binding. Offline contract tests cover agent/tier/default/env precedence, provider changes and endpoint defaults, adapter field mapping, credential readiness, cache isolation and config round-trips. A local mock compatible server verifies two agents can use different endpoints and keys. Security tests cover secret non-disclosure, restricted URLs, traversal and tool permissions. Typecheck, build and existing tests pass; opt-in provider smoke tests use real credentials outside CI.

### Phase 9 — Streaming and live office (P1)

Use DeepAgents/LangGraph streaming with updates, messages and custom events, including subgraphs. Normalize events to a versioned, redacted envelope containing run ID, sequence, timestamp, agent identity when determinable, event type and safe payload. Do not assume every stream namespace directly identifies an office agent; test nested delegations and unknown namespaces.

Add an authenticated SSE endpoint for run events, bounded buffering, disconnect cleanup and reconnect using event IDs with a documented replay/retention policy. Build a `LiveDriver` mapping normalized events to the existing office scene while retaining scripted mode. Define behavior for gaps, duplicates and slow clients.

**Acceptance:** An offline mock run displays delegation, progress, artifacts and gates in the office; reconnect replays retained events without duplicate state transitions. No keys or sensitive prompts leak in event payloads.

### Phase 10 — Durable execution, memory and skills (P1)

- Evaluate the LangGraph SQLite checkpointer against this repo's Node runtime, deployment model and existing libSQL database; choose a supported saver and explicitly manage its lifecycle, migrations, locking and backup. Keep `MemorySaver` for tests.
- Design restart semantics before switching from the existing `run.json` replay. Persist the outer graph with stable thread IDs; separately establish whether and how the inner DeepAgents graphs are checkpointed. An outer checkpoint alone does **not** preserve an executing inner agent. Address idempotency of tool side effects, gate decisions, concurrency and crash recovery.
- Add opt-in role-specific `SKILL.md` and `AGENTS.md` files, with reviewed content and explicit backend routing. Consider `CompositeBackend`/store for cross-run memory only with tenant/run boundaries, retention, access controls and a deletion mechanism.
- Evaluate `interruptOn` for selected sensitive operations and structured output by role, with compatibility tests per model. Do not enable arbitrary shell execution by default.

**Acceptance:** A process restart at a gate resumes once without duplicate side effects. Separately test interruption during an inner agent/tool call and document the supported recovery boundary. Memory isolation/deletion, skill loading and permission denials have automated tests.

### Phase 11 — Capability catalog and UX (P2)

Add a curated, versioned model catalog and extend probes to independently report completion, tool calling, structured output and streaming, distinguishing **unknown**, **passed**, and **failed**. Context limits and prices should be sourced and timestamped rather than inferred from a small probe; never run an expensive maximum-context test implicitly. Show per-agent capability and cost estimates, preserving arbitrary custom model names. UI should explain which capabilities each role needs.

**Acceptance:** A model that cannot reliably call tools or produce required structured output is flagged before a run; operators can still configure an uncatalogued compatible model with explicit warnings.

### Phase 12 — Operations and cost controls (P2)

Add per-agent/provider latency, token usage and estimated cost, with prices versioned and unknown costs labeled. Integrate optional LangSmith tracing with explicit consent and redaction. Make fallback and routing decisions visible; never silently change providers or send sensitive data to a new provider without policy approval. Document deployment, key rotation, rate limits, retention, troubleshooting and rollback.

**Acceptance:** Operators can trace a mock multi-provider run, see fallback events and enforce budgets without revealing credentials. Deployment and rollback procedures are tested.

## 4. Migration, tests and rollout

1. Snapshot/export existing non-secret bindings and record current behavior. Audit existing `headers` before migrating; exports may already contain literal values.
2. Ship Phase 8 behind compatible defaults. Migrate schema additively, retaining the six existing IDs and precedence. Test SQLite upgrade and rollback, including mixed old/new configurations and fallbacks.
3. Test offline with mocks in CI: binding and adapter unit tests; config API and UI round-trip; two distinct mock endpoints and credentials; hierarchy and QA-tool authorization; redaction, cache collision, URL policy and permission checks. Run `npm run typecheck`, `npm run build`, and the existing Playwright suite (`npm test`), subject to environment prerequisites.
4. Use optional, separately controlled smoke tests for each real provider and credential mechanism. Report provider/model/version and skip reasons; never require keys in normal CI.
5. Roll out live streaming and durable checkpoints separately behind flags. Test process termination, gate resume, SSE reconnect, duplicate side effects and rollback. Maintain documented replay behavior for pre-migration runs.

**Sizing:** Phase 8 is a large foundation, not a small patch; deliver adapter/security/UI slices incrementally. Phase 9 depends on the streaming contract. Phase 10 can proceed after the Phase 8 safety work. Phases 11–12 build on the provider contract and telemetry.

## Appendix A — Configuration example supported in Phase 8+

Each override selects a model independently. This is a configuration shape, not a list of 20 required overrides: agents without an override inherit the tier or default. Replace endpoints and model IDs with real values and set the referenced environment variables **on the server**. Confirm endpoint policy (`DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS`, `DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS`, `DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS`) before using local or private addresses.

```json
{
  "default": {
    "provider": "openai",
    "model": "gpt-4.1-mini",
    "apiKeyEnv": "OPENAI_API_KEY",
    "fallback": {
      "provider": "anthropic",
      "model": "claude-haiku-4-5",
      "apiKeyEnv": "ANTHROPIC_API_KEY"
    }
  },
  "tiers": {
    "2": {
      "provider": "ollama",
      "model": "qwen2.5-coder:32b",
      "authMode": "none"
    }
  },
  "agents": {
    "aria": {
      "provider": "anthropic",
      "model": "claude-opus-4-6",
      "apiKeyEnv": "ANTHROPIC_API_KEY",
      "maxTokens": 4096
    },
    "arka": {
      "provider": "azure-openai",
      "model": "gpt-4.1",
      "azureInstanceName": "corp-aoai-prod",
      "azureDeployment": "gpt-41-arch",
      "apiVersion": "2024-10-21",
      "apiKeyEnv": "AZURE_OPENAI_API_KEY"
    },
    "sekar": {
      "provider": "aws-bedrock",
      "model": "anthropic.claude-sonnet-4-5-20250929-v1:0",
      "awsRegion": "us-east-1",
      "authMode": "aws-chain"
    },
    "dewa": {
      "provider": "custom",
      "model": "internal-devops-coder",
      "baseUrl": "https://other-gateway.example.com/v1",
      "apiKeyEnv": "OTHER_GATEWAY_API_KEY",
      "headers": {
        "X-Client-App": "3d-office-deepagents"
      },
      "headerSecrets": {
        "X-Tenant-Token": "OTHER_GATEWAY_TENANT_TOKEN"
      }
    }
  }
}
```

### Implemented Phase 8 & Phase 9 notes & recovery boundary

- **Providers & presets (Phase 8):** Locked native packages (`@langchain/openai`, `@langchain/anthropic`, `@langchain/google-genai`, `@langchain/ollama`, `@langchain/aws`) back `openai`, `anthropic`, `google`, `ollama`, `azure-openai` and `aws-bedrock`. `openai-compatible` includes tested tool-calling presets (`openrouter`, `together`, `fireworks`, `groq`, `deepseek`, `cerebras`). `custom` targets OpenAI Chat Completions (`/v1/chat/completions`) endpoints with tool calling — arbitrary non-OpenAI schemas are not supported.
- **DeepAgents 1.17.1 & permissions (Phase 8):** `graph.ts` compiles all 20 `org.js` agents with `name: agent.id`, enforces first-match-wins `FilesystemPermission[]` rules per role/tier alongside symlink/traversal-hardened `tools.ts`, disables `general-purpose` subagent delegation without duplicating `SummarizationMiddleware`, delegates model identity through `ResilientChatModel`, and binds `run_tests` exclusively to QA (`qori`, `tari`, `fajar`).
- **Streaming, SSE & recovery boundary (Phase 9):** `phases.ts` and `runner.ts` stream `updates`, `messages`, and `custom` chunks (`subgraphs: true`) into versioned `RunStreamEvent` (`1.0`) envelopes (`agentId: null` on unknown namespaces), served via authenticated `GET /api/runs/[id]/events` (`Last-Event-ID` replay, bounded `DEEPAGENTS_SSE_RETENTION_EVENTS` ring buffer + `events.jsonl`, `stream.gap` signaling, slow-client coalescing) and rendered by opt-in `LiveDriver` while scripted `Engine` mode stays default. **Recovery boundary:** SSE replay provides UI stream continuity only; durable in-flight inner-agent checkpointing across process crashes remains **Phase 10** (not claimed here — restarts continue to replay from the last completed phase boundary in `run.json`).

## Appendix B — References

- [DeepAgents.js repository](https://github.com/langchain-ai/deepagentsjs) and its [hierarchical example](https://github.com/langchain-ai/deepagentsjs/tree/main/examples/hierarchical), [streaming examples](https://github.com/langchain-ai/deepagentsjs/tree/main/examples/streaming), and [source](https://github.com/langchain-ai/deepagentsjs/tree/main/libs/deepagents/src).
- [LangChain JavaScript model initialization](https://github.com/langchain-ai/langchainjs/blob/main/libs/langchain/src/chat_models/universal.ts).
- Local baseline: `package-lock.json`, `lib/server/agents/graph.ts`, `lib/server/agents/run-graph.ts`, `lib/server/llm/`, `lib/server/config/store.ts`, `lib/office/view/ai.js`, and existing `tests/`.

Upstream `main` evolves independently of this project's lockfile. Validate APIs and defaults against the exact installed package version before implementation.
