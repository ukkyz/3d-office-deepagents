# Deep Agents Integration Plan — Enterprise Agent Office

> Proposal · 2026-12-03 · target `deepagents@1.17.1` (LangChain 1.6.x / LangGraph 1.6+)
> Scope: turn the scripted 3D office into a real multi-agent harness where **every one of the 20 agents can run on its own AI provider, model, endpoint and key**.
>
> **Implementation note (2026-12-04):** Phases 0–1 and the operator console now run in one Next.js App Router application. The legacy `src/`, `server/`, `web/`, `dist/`, Hono, esbuild and standalone-static-server paths mentioned below are historical; current source lives in `app/`, `components/` and `lib/`.
>
> **Phase 4 (gates / HITL) and Phase 5 (artifacts / playbook) are implemented** — see §11 for the shipped design, the route table and the files involved. Phase 3 (SSE + LiveDriver) remains a design proposal; the scripted office engine is unchanged.

---

## 1. Executive summary

The repository is a polished Three.js front end wrapped around a **deterministic simulation**. The 20 "agents" are animated personas; every decision, artifact, gate result and test result is pre-scripted. There is no LLM, no network call and no provider configuration anywhere.

`deepagents.js` supplies exactly what is missing: a batteries-included agent harness (planning, virtual filesystem, sub-agents, summarization, human-in-the-loop) built on LangGraph, and it is provider-agnostic — any tool-calling chat model works, including custom OpenAI-compatible endpoints.

**Recommendation:** run deepagents on a small **Node server**, stream its events to the browser over **SSE**, and keep the existing engine as the *choreography layer* that turns those events into walking, bubbles, packets, gates and playbook updates. Keep the scripted engine as the offline/demo mode so the current 21 tests and the zero-dependency single-file build survive untouched.

Rejected alternative: bundling `deepagents/browser` into `dist/index.html`. It works in principle, but it puts API keys in the browser, adds several MB to a single-file bundle, and makes esbuild resolve the LangChain/LangGraph dependency graph in the browser. Keep it only as an optional "local-only" experiment.

---

## 2. Current-state review

| Area | File(s) | What it does today | Assessment |
| --- | --- | --- | --- |
| Org | `src/sim/org.js` | 20 agents, 3 tiers, 9 rooms, reporting lines, desk/seat layout | Good — keep as the single source of truth |
| Engine | `src/sim/engine.js` | Generator-based state machine (`*workflow()`) yielding scripted stages with fixed durations; event bus (`on`/`emit`); movement, packets, gates, artifacts, test status | Good structure, but it is a *script*, not an agent runtime. Gates always pass; defects are injected by a flag; test results are assigned, never run |
| Analysis | `src/sim/analyze.js` | Keyword matching against 8 hard-coded ERP capabilities (tax, inventory, payroll, sales, procurement, approval, report, integration) → synthetic stories, ACs, components, risks, ADRs | This is where real AI replaces templates. Keep as the offline analyzer |
| Artifacts | `src/sim/playbook.js` | Renders the markdown playbook, Gherkin feature, Playwright spec + config, store-only ZIP | Solid renderers; reuse them on real agent output |
| View | `src/view/scene.js`, `ui.js`, `md.js` | Three.js office, CSS2D tags, packets, camera presets, panels (Playbook / Tests / Scenario / Log / Org), agent card | Strong; needs a provider tab and a live-mode driver |
| Build / run | `build.mjs`, `serve.mjs` | esbuild → one self-contained `dist/index.html` (≈675 KB); 12-line static server | No API layer, no persistence, no place for secrets |
| Tests | `tests/engine.spec.js` (16), `tests/office.spec.js` (5) | Logic invariants (TDD order, determinism, gates) + browser smoke | Good safety net; must stay green |

**Strengths to preserve:** strict sim/view separation, the event bus as a seam, determinism (seeded RNG), zero runtime dependencies, a working bundle export.

**Gaps against the goal:** no model/provider abstraction; no server (so no safe key storage, no streaming, no run persistence); the workflow cannot replan, fail, or ask a human; generated specs reflect keyword templates rather than the actual request; `dist/index.html` is committed while there is no `.gitignore`, CI, `engines` field or LICENSE file.

---

## 3. What deepagents.js provides (verified against the source at v1.17.1)

| Capability | API | Use here |
| --- | --- | --- |
| Agent factory | `createDeepAgent({ model, tools, systemPrompt, subagents, middleware, stateSchema, responseFormat, contextSchema, checkpointer, store, backend, interruptOn, name, memory, skills, permissions })` → compiled LangGraph agent | One per office agent |
| Planning | built-in `write_todos` | Phase plan that drives the pipeline chips |
| Virtual filesystem | `read_file`, `write_file`, `edit_file`, `ls`, `glob`, `grep`; backends `StateBackend` (default), `FilesystemBackend`, `StoreBackend`, `CompositeBackend`, `ContextHubBackend`, `LocalShellBackend`, sandboxes | Shared run workspace: `/playbook`, `/artifacts`, `/tests` |
| Sub-agents | `task` tool; `SubAgent` (declarative), `CompiledSubAgent` (`runnable`), `AsyncSubAgent` (`graphId`); `mode: "isolated" \| "fork"` | The 3-tier org; a lead is itself a deep agent nested in Aria (`examples/hierarchical` pattern) |
| Structured output | `responseFormat` (zod / tool strategy / provider strategy), also per sub-agent | Stories, ACs, ADRs, threats, defects as validated JSON instead of templates |
| Human in the loop | `interruptOn` + checkpointer + `thread_id`; resume with `new Command({ resume: { decisions: [...] } })` | Gates G1, G2, G3.n, G4 |
| Streaming | `agent.stream(input, { streamMode: ["updates","messages","custom"], subgraphs: true })` → `[namespace, mode, data]`; sub-agent namespaces start with `tools:`; tools emit progress via `config.writer` | The event feed that animates the office |
| Context management | summarization middleware, memory (`memory: [...]`), skills (`skills: ["/skills/"]`), filesystem `permissions` | Long SDLC runs; Pandu is the only writer of `/playbook` |
| Providers | model string `"provider:model"` (resolved by `initChatModel`) or a chat-model instance; deepagents is "provider agnostic — works with tool-calling chat models" | Per-agent model binding (§5) |

Security posture to respect: deepagents follows a **"trust the LLM"** model — boundaries must be enforced at the tool/sandbox/permission layer, not in prompts.

---

## 4. Target architecture

```
Browser (existing static app)                  Node server (new)
┌────────────────────────────────┐            ┌────────────────────────────────────────┐
│ scene.js  Three.js office      │            │ HTTP: static dist/ + /api/*  (Hono)     │
│ ui.js     panels               │  SSE       │ RunManager   one graph + thread per run │
│ engine.js choreography         │◄──────────►│ Director     LangGraph stream → events  │
│   ├─ ScriptedDriver (today)    │  REST      │ AgentGraph   org.js → deepagents tree   │
│   └─ LiveDriver (new)          │            │ ModelRegistry per-agent providers/keys  │
│ md.js / playbook.js renderers  │            │ Tools, middleware, gates (HITL)         │
└────────────────────────────────┘            └───────────────────┬────────────────────┘
                                                                  │ HTTPS
                 ┌──────────────┬──────────────┬──────────────┬───┴──────────┐
              OpenAI        Anthropic       Google      Ollama / vLLM    custom
            (native)        (native)       (native)    (OpenAI-compat)  gateway
```

Design rules:

1. `org.js` remains the single source of truth for who exists and who reports to whom. The server imports the same file.
2. The browser never receives an API key — only agent ids, model labels and capability status.
3. Scripted mode is never removed: it is the fallback when no provider is configured and the fixture for the existing tests.
4. Both drivers call the same engine API (`log`, `packet`, `openGate`/`closeGate`, `publish`, `setTests`, `sendTo`, `emit('artifact')`), so the 3D scene, panels and ZIP export keep working without modification.

---

## 5. Provider layer — a custom AI API per agent

This is the core of the request: each bot may use a different provider.

### 5.1 Binding model and resolution

```jsonc
// config/agents.json — non-secret, committed as config/agents.example.json
{
  "default": { "provider": "openai-compatible", "model": "gpt-4.1-mini",
               "baseUrl": "https://api.openai.com/v1", "apiKeyEnv": "OPENAI_API_KEY" },
  "tiers": {
    "0": { "provider": "anthropic", "model": "claude-sonnet-4-6", "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "2": { "provider": "openai-compatible", "model": "qwen2.5-coder:32b",
           "baseUrl": "http://localhost:11434/v1", "apiKeyEnv": "OLLAMA_API_KEY" }
  },
  "agents": {
    "aria":  { "provider": "anthropic", "model": "claude-opus-4-6", "apiKeyEnv": "ANTHROPIC_API_KEY" },
    "joko":  { "provider": "openai-compatible", "model": "deepseek-chat",
               "baseUrl": "https://api.deepseek.com/v1", "apiKeyEnv": "DEEPSEEK_API_KEY" },
    "fajar": { "provider": "openai-compatible", "model": "llama-3.3-70b-versatile",
               "baseUrl": "https://api.groq.com/openai/v1", "apiKeyEnv": "GROQ_API_KEY" }
  }
}
```

Resolution order per agent: **agent override → tier default → global default → env fallback (`DEEPAGENTS_MODEL`)**. Schema validated with zod; unknown providers rejected at startup with a clear message.

### 5.2 Provider catalog

| Kind | Covers | Adapter |
| --- | --- | --- |
| `openai` | OpenAI native | `initChatModel("openai:<model>")` — note LangChain 1.6 routes `openai:` strings through the Responses API by default |
| `openai-compatible` | OpenRouter, Groq, Together, Fireworks, DeepSeek, xAI, Perplexity, Cerebras, vLLM, LM Studio, Ollama `/v1`, LiteLLM, corporate gateways | `new ChatOpenAI({ model, apiKey, temperature, maxTokens, configuration: { baseURL, defaultHeaders }, useResponsesApi: false })` |
| `anthropic` | Anthropic | `ChatAnthropic` |
| `google` | Gemini | `ChatGoogleGenerativeAI` |
| `native-*` | Bedrock, Azure, Mistral, Cohere, Ollama, … | `initChatModel("<provider>:<model>")`; each needs its `@langchain/*` package installed (optional peers) |
| `custom` | any endpoint | base URL + headers + protocol (`openai` \| `anthropic` \| `gemini`) |

`initChatModel` provider keys present in `langchain@1.6.10`: openai, azure_openai, anthropic, bedrock, aws, google, google-genai, google-vertexai, google-vertexai-web, mistral, mistralai, groq, cohere, fireworks, together, xai, deepseek, perplexity, cerebras, ollama, langsmith.

### 5.3 Server-side factory

```ts
// server/llm/factory.ts
import { ChatOpenAI } from "@langchain/openai";
import { initChatModel } from "langchain";

export function buildModel(b: ModelBinding, secrets: SecretStore) {
  const apiKey = secrets.get(b.apiKeyEnv ?? defaultEnvFor(b.provider));
  if (b.provider === "openai-compatible" || b.provider === "custom") {
    return new ChatOpenAI({
      model: b.model,
      apiKey,
      temperature: b.temperature ?? 0,
      maxTokens: b.maxTokens,
      timeout: b.timeoutMs ?? 120_000,
      maxRetries: b.maxRetries ?? 2,
      useResponsesApi: b.responsesApi ?? false,      // gateways usually speak Chat Completions only
      configuration: { baseURL: b.baseUrl, defaultHeaders: b.headers },
    });
  }
  return initChatModel(`${b.provider}:${b.model}`, { apiKey, temperature: b.temperature ?? 0 });
}
```

Instances are cached per `(provider, model, baseUrl, key fingerprint)` so twenty agents share a handful of clients. Because `createDeepAgent` and `SubAgent.model` both accept instances, each agent can point at a different provider with no other code change.

### 5.4 Secrets

- Keys live **only on the server**: `.env` in development, platform secrets in production; an encrypted local store is a later option.
- The API returns `{ configured: true, keyHint: "…a1b2" }` — never the key. Add a test that asserts no key material appears in any `/api/*` response or in the client bundle.
- Optional "session key" mode (user pastes a key into the UI, held in server memory for that session only) is useful for a hosted demo but must be opt-in and off by default.

### 5.5 Capability probing

deepagents needs **tool-calling** chat models. "Test connection" runs a small probe: one-token completion, a `bindTools` round trip, optional structured output. Store `{ ok, toolCalling, structuredOutput, streaming, latencyMs, error }` per binding and surface warnings in the UI ("this model cannot call tools — the agent will not be able to delegate or write files").

### 5.6 Resilience, limits and cost

- `modelFallbackMiddleware([primary, fallback])` and `modelRetryMiddleware` per agent.
- `modelCallLimitMiddleware` / `toolCallLimitMiddleware` per run to stop runaway loops.
- Token usage from `usage_metadata` on streamed chunks → per-agent usage table and an estimated cost using an editable price table.
- Routing presets: *frugal* (cheap models for tier 2), *balanced*, *max quality*.

### 5.7 UI

- New **AI Providers** tab in the right panel: global default, tier defaults, per-agent overrides (provider, model, base URL, key env var, temperature), Test button, preset selector, import/export JSON.
- Model badge on each row of the Org tree and on the agent card ("Aria · anthropic/claude-opus-4-6 · ✓").
- A **Live AI / Simulated** switch next to *Submit request*; live mode is disabled with an explanation when no binding is configured.

---

## 6. Mapping the office onto deepagents

### 6.1 Hierarchy

Root = Aria. Her sub-agents are the seven leads plus Pandu; each lead is a full deep agent whose sub-agents are its specialists — the `examples/hierarchical` pattern, three levels deep.

```ts
// server/agents/graph.ts — built from src/sim/org.js
const specialists = (leadId: string) =>
  directReports(leadId).map((id) => ({
    name: id,                                   // must equal the office agent id
    description: `${AGENT_BY_ID[id].role}. ${AGENT_BY_ID[id].duty}`,
    systemPrompt: promptFor(AGENT_BY_ID[id]),
    model: registry.model(id),                  // ← per-agent provider
    tools: toolsFor(AGENT_BY_ID[id]),
    responseFormat: schemaFor(AGENT_BY_ID[id]), // optional structured handoff
  }));

const lead = (id: string): CompiledSubAgent => ({
  name: id,
  description: `${AGENT_BY_ID[id].role}. ${AGENT_BY_ID[id].duty}`,
  runnable: createDeepAgent({
    name: id, model: registry.model(id), systemPrompt: promptFor(AGENT_BY_ID[id]),
    tools: toolsFor(id), subagents: specialists(id), backend, checkpointer, store,
  }),
});

export const aria = createDeepAgent({
  name: "aria", model: registry.model("aria"), systemPrompt: promptFor(AGENT_BY_ID.aria),
  tools: toolsFor("aria"),
  subagents: ["pandu", "bima", "arka", "eka", "qori", "sekar", "dewa"].map(lead),
  interruptOn: { open_gate: true },
  backend, checkpointer, store,
});
```

Notes:

- Sub-agent `name`s must equal the office ids so the Director can attribute stream events to people.
- Every `createDeepAgent` also registers a `general-purpose` sub-agent by default. Either disable it per provider/model with `registerHarnessProfile("<provider[:model]>", { generalPurposeSubagent: { enabled: false } })` or teach the Director to fold its activity into the delegating agent.
- Three levels of nesting multiply token cost; see §10 for a "lite roster" default.

### 6.2 Prompts

Generated from `org.js` (`role`, `duty`, `boss`, tier) plus a shared SDLC contract (phases, gate criteria, TDD rule, workspace layout, what to return to the delegator). Keep all process text in `server/agents/prompts.ts` so it is reviewable in one place.

### 6.3 Tools

Built-ins used as-is: `write_todos`, `read_file`, `write_file`, `edit_file`, `ls`, `glob`, `grep`, `task`.

Custom SDLC tools (each emits `config.writer` progress so the office animates):

| Tool | Owners | Purpose | Writes |
| --- | --- | --- | --- |
| `record_story` / `record_acceptance_criteria` | ayu, bima | structured backlog | `/playbook/requirements.json` |
| `record_adr`, `record_threat` | arka, rangga, mawar, sekar | design decisions, STRIDE | `/playbook/architecture.md` |
| `record_test_case` | tari, fajar | Gherkin + Playwright, authored before code | `/tests/iteration-N.feature`, `/tests/iteration-N.spec.js` |
| `run_tests` | fajar | run Playwright in a sandbox (Phase 6) | `/reports/iteration-N.json` |
| `raise_defect`, `resolve_defect` | qori, eka | defect register | `/playbook/defects.json` |
| `open_gate` | aria | HITL gate | `/playbook/gates.md` |
| `publish_playbook` | pandu | version bump + change log | `/playbook/playbook.md` |
| `submit_artifact` | all | artifact register entry | `/artifacts/<phase>/<slug>.md` |

### 6.4 Shared workspace

- The default `StateBackend` keeps files in graph state. `files` is **not** in the sub-agent state exclusion list, so every sub-agent inherits the parent's files and returns its updates — one shared workspace per run, no extra plumbing.
- For persistence across runs, switch to `CompositeBackend` (state for scratch + `FilesystemBackend({ rootDir: "runs/<runId>" })` or `StoreBackend`). Decide in Phase 5.
- Layout: `/playbook/…`, `/artifacts/…`, `/tests/…`, `/src/…` (only if code generation is enabled), `/skills/…`.
- `permissions` keeps ownership honest: only Pandu writes `/playbook/**`; build agents write `/src/**`; QA owns `/tests/**`.

### 6.5 Gates = human in the loop

`interruptOn: { open_gate: true }` on Aria, with a checkpointer and a `thread_id` per run.

1. Aria calls `open_gate` → the graph interrupts.
2. Server emits `gate.opened` with the criteria; attendees walk to the War Room.
3. The user approves or rejects in the UI.
4. Server resumes with `new Command({ resume: { decisions: [{ type: "approve" }] } })` → `gate.closed`.

An "auto-approve" toggle keeps demos unattended; the scripted mode remains the fully deterministic option.

### 6.6 Phases and the TDD contract

- Pipeline chips follow real progress: Aria's `write_todos` plan maps to phases, and a small middleware emits `phase` custom events on todo transitions.
- **TDD guard** (deterministic, not prompt-only): middleware around `write_file` that rejects writes under `/src/**` while the matching `/tests/iteration-N.spec.js` does not exist, and rejects edits to `/tests/**` once the build step has started. The rejection is returned as a tool error the model can act on.

### 6.7 Replacing `analyze.js`

Keep it for scripted mode. In live mode, requirements come from Ayu/Bima through `responseFormat` (zod) into the same `run.stories[].acs[]` shape the renderers already consume — or the agents write the files directly and the existing `buildFeature`/`buildSpec` functions become validators. Either way `playbook.js` and the ZIP export keep working.

---

## 7. Event protocol and the Director

The Director converts LangGraph stream items into normalized office events.

| Event | LangGraph source | Office effect |
| --- | --- | --- |
| `run.started` | `POST /api/runs` | reset scene, status → running |
| `phase` | `custom` writer / todos | pipeline chip |
| `agent.state` | namespace → agent id | walking / working / meeting + bubble |
| `agent.token` | `messages` mode | streaming thought in the log (throttled) |
| `delegation` | `model_request` update containing a `task` tool call | packet down: `from` → `args.subagent_type`, label = `args.description` |
| `report` | `tools` update with a `ToolMessage` for `task` | packet up with the result |
| `tool.call` / `tool.result` | `messages` mode tool chunks / `ToolMessage` | log line, artifact chip |
| `file.written` | `files` state diff / fs middleware | playbook and artifact panels update |
| `todo.updated` | todos state | task board |
| `gate.opened` / `gate.closed` | interrupt / resume | War Room meeting, gate register |
| `usage` | `usage_metadata` | cost panel |
| `run.completed` / `run.failed` | stream end / error | status complete or failed |

Attribution details:

- Stream with `agent.stream(input, { streamMode: ["updates", "messages", "custom"], subgraphs: true })`; each item is `[namespace, mode, data]`.
- The namespace is a tuple: `[]` is Aria; each `tools:<id>` segment is one delegation level. **Verify the nested-tuple shape for lead → specialist in a Phase 3 spike.**
- The pregel task id in `tools:<id>` is not the tool-call id, so correlate a new namespace with its pending `task` call by matching the sub-agent's first human message against `args.description` (fallback: FIFO). Maintain a `namespace → agentId` map; on `report`, close the mapping.
- Throttle `agent.token` to roughly 10/s and coalesce `file.written` events.

Client side, `LiveDriver` feeds these events into the existing engine methods, so `scene.js` and `ui.js` need no structural change.

---

## 8. HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | liveness, deepagents version |
| GET | `/api/config` | providers, bindings, capability results (no secrets) |
| PUT | `/api/config` | update bindings → `config/agents.json` |
| POST | `/api/config/test` | probe a binding |
| GET | `/api/agents` | org tree with the resolved model per agent |
| POST | `/api/runs` | `{ type, title, details, iterations, seed, mode: "live" \| "sim" }` → `{ runId, threadId }` |
| GET | `/api/runs/:id/events` | SSE event stream |
| POST | `/api/runs/:id/gate` | `{ gateId, decision: "approve" \| "reject", note }` → resume |
| POST | `/api/runs/:id/cancel` | abort via `AbortSignal` |
| GET | `/api/runs/:id/bundle` | ZIP built on the server |
| GET | `/api/runs` | run history |

Hono + `@hono/node-server` is the suggested framework (already used by the deepagents examples); plain `node:http` also works. `serve.mjs` stays as the static demo server.

---

## 9. Roadmap

Estimates are for one developer working part-time.

| Phase | Scope | Effort | Acceptance |
| --- | --- | --- | --- |
| **0. Groundwork** | dependencies; TypeScript for `server/` (`tsx` dev, `tsc` build); `.gitignore` (`node_modules`, `runs/`, `.env`), `.env.example`, `engines` | 0.5–1 d | `npm test` and `npm run build` unchanged; `npm run dev` serves UI + API on one port |
| **1. Provider registry + UI** | `ModelRegistry`, `config/agents.json`, secrets handling, `/api/config*`, AI Providers tab, agent badges, capability probe | 2–3 d | each of the 20 agents can be pointed at a different provider/model/endpoint and passes a connection test; no key appears in any response or in the bundle |
| **2. Agent graph** | hierarchy from `org.js`, prompts, SDLC tools, workspace layout, structured outputs | 3–4 d | a CLI run (`npm run agent -- "<title>"`) completes Intake → Operate with real models and writes `runs/<id>/playbook/playbook.md`, `tests/*.feature`, `tests/*.spec.js` |
| **3. Director + SSE + LiveDriver** | stream mapping, normalized events, client driver, mode switch, throttling, cancel | 3–4 d | the 3D office animates real delegations; scripted mode untouched |
| **4. Gates (HITL)** ✅ | checkpointer, `interrupt()`, gate card, resume, auto-approve, resume after reload | 2 d | a run pauses at G1, waits for the user, and continues on approve; rejecting sends the agents back to rework |
| **5. Artifacts and playbook** ✅ | render the playbook from real files, artifact register, server-side bundle | 2–3 d | the Playbook/Tests/Scenario tabs and the ZIP reflect what the agents actually wrote |
| **6. Real test execution** ✅ | sandbox backend, `run_tests`, test table from real results, security review | 3–5 d | the Tests tab shows real Playwright outcomes; RED before GREEN is observed, not asserted |
| **7. Hardening** ✅ | auth, rate limits, budgets, fallbacks, LangSmith tracing toggle, Docker, deployment docs | 3–5 d | safe to expose to a small team |

Phases 0–5 are roughly 3–4 weeks part-time. Phases 4 and 5 shipped together; see §11.

---

## 10. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| **Cost and latency**: 20 agents × several phases × iterations | default to a *lite roster* (Aria + 7 leads; specialists invoked on demand); cheap models for tier 2 via presets; per-run model/tool call limits; show live token cost |
| **Weak or incompatible models**: some endpoints do not support tool calling or structured output | capability probe at bind time; block live runs for agents whose model cannot call tools; `toolStrategy` fallbacks; per-agent fallback model |
| **"Trust the LLM"**: agents can do anything their tools allow | filesystem `permissions` per agent; no secrets in prompts; HITL on gates and on any shell/deploy tool; `LocalShellBackend` is *unsandboxed* — development only, use a container or sandbox provider for anything shared |
| **Non-determinism** breaks the existing guarantees | scripted mode stays the default for tests and demos; live mode is explicitly non-deterministic; record stream fixtures for regression tests |
| **Stream attribution** (namespace ↔ agent) is fiddly | spike in Phase 3; correlate by delegated description; fall back to FIFO; show an "unattributed" bubble rather than mislabeling |
| **Runaway or looping agents** | recursion and call limits, wall-clock timeout per phase, cancel endpoint |
| **Key leakage** | server-only secrets, redacted API, automated test asserting no key material in responses or bundle |
| **Serverless mismatch** | see §12 |

---

## 11. Testing strategy

- **Keep all 21 existing tests green** — they cover scripted mode and must not be weakened.
- **Unit:** binding resolution and secret redaction; Director mapping from recorded stream fixtures; TDD guard; gate resume; ZIP/bundle from real files.
- **Offline integration:** run the whole graph with a fake tool-calling model (`langchain` exports `FakeToolCallingModel` / `fakeModel`) and assert the normalized event sequence — no network, no keys.
- **Contract:** snapshot the SSE event schema; the client driver is typed against it.
- **Browser:** live mode against a stub server (fixture events), provider tab interactions, gate approve/reject flow, "no key in DOM/network" assertion.
- **Optional evals:** a handful of golden requests scored on artifact quality (stories have Given/When/Then, tests are runnable, ADRs cite rationale).

---

## 12. Deployment notes

- **Local:** `npm run dev` runs the Next.js UI and API route handlers on one port (`http://localhost:3000`).
- **Docker:** multi-stage Node 22 `Dockerfile` (non-root `node` user, persistent `/app/runs` & `/app/data` volumes, `HEALTHCHECK` against `/api/health`) plus `docker-compose.yml`. Note: if Docker is unavailable in a sandboxed CI/build environment, image build is skipped there and verified on a Docker-enabled host.
- **CI:** `.github/workflows/ci.yml` installs dependencies on Node 22, runs `npm run typecheck`, `npm run build`, and the offline Playwright suite.
- **Vercel:** checked via the Vercel connector (`vercel.list_projects`) — **no Vercel project is linked** to this repository (`projects: []`). The scripted 3D office (`/`) can run anywhere, whereas live DeepAgents runs, filesystem `runs/` persistence, in-flight LangGraph sessions, and Docker/local Playwright execution require a long-running Node host (e.g. Docker / Fly / Railway / Render) rather than ephemeral serverless functions.

### 12.1 Implementation — Phase 6 (Real test execution) and Phase 7 (Hardening)

- **Test runner substrate (`lib/server/agents/test-runner.ts`)**: `LocalTestRunner` (guarded by `DEEPAGENTS_TEST_EXECUTION=local` and `DEEPAGENTS_TEST_ALLOWED_URLS`) and `DockerTestRunner` (`--network none --read-only`, pinned `mcr.microsoft.com/playwright:v1.58.0-noble`, CPU/memory/PID caps, `:ro` workspace mount, actionable error when `docker` binary is absent). Both strip secrets via `sanitizedChildEnv`, enforce wall-clock timeouts with process-tree kills, cap output size, redact via `lib/server/redact.ts`, and persist `TestRunRecord` under `runs/<runId>/tests/<testRunId>.json`.
- **QA-only tool & RED → GREEN (`tools.ts`, `graph.ts`, `phases.ts`)**: `createRunTestsTool` is bound exclusively to `qori`, `tari`, and `fajar` and writes no artifacts directly. Iteration phases execute RED before model build and GREEN after, setting `tddVerified: true` only when RED failure precedes GREEN pass, and degrading honestly to `provenance: "execution unavailable"` when execution is off or unavailable.
- **Security review (`security.ts`, `schemas.ts`, `runner.ts`, `gate/route.ts`)**: `scanSecuritySignals` inspects test output and workspace files, labeling origin (`signal` | `model` | `baseline`). `SecurityFindingsArtifactSchema` rejects `approved: true` with unresolved `critical|high` findings, and `POST /api/runs/[id]/gate` blocks G3.n/G4 approval (`409 SECURITY_BLOCKED`) while diagnostics are surfaced on `/runs`.
- **Test APIs, CLI & UI**: `POST /api/runs/[id]/tests` (`202` with `testRunId`, `409` on in-flight conflict), `GET /api/runs/[id]/tests`, `GET /api/runs/[id]/tests/[testRunId]`, `npm run agent -- tests <runId> [--grep @G3.1]`, and the Tests tab on `/runs`.
- **Auth & RBAC (`lib/server/auth.ts`, `lib/server/guard.ts`, `app/(console)/layout.tsx`)**: scrypt-hashed credentials (`DEEPAGENTS_ADMIN_*` `operator`, `DEEPAGENTS_VIEWER_*` `viewer`), HMAC-signed `httpOnly` `SameSite=Lax` cookies (`Secure` on HTTPS/prod), `/api/auth/{login,logout,session}`, server-side console auth gate, and authenticated `reviewer` recording on gates. Public scripted 3D demo reads (`/`, `/api/office` GET, `/api/config` GET sanitized, `/api/workflow`, `/api/health`) remain accessible without auth.
- **Rate limiting, budgets, cancellation, resilience & observability**: sliding-window rate limiter (`429` + `Retry-After`), `RunBudgetAccountant` + phase wall-clock timeouts + `recursionLimit` + `POST /api/runs/[id]/cancel`, `ResilientChatModel` with per-agent `fallback` bindings + `CircuitBreakerRegistry` surfaced on `/api/health`, and `LANGSMITH_TRACING` (off by default) + redacted structured JSON logs (`lib/server/observability.ts`).

---

## 13. Decisions needed

1. **Server language:** TypeScript for `server/` (recommended — deepagents' types are a real safety net for a 20-agent config surface) or plain ESM JavaScript like the rest of the repo.
2. **Default roster:** all 20 agents live, or the "lite" roster (Aria + 7 leads, specialists on demand).
3. **Day-one providers:** which adapters ship first — OpenAI-compatible + Anthropic + Google + Ollama is the suggested set.
4. **Code generation:** do agents write application code under `/src` (needs a sandbox), or only the playbook, specs and tests?
5. **Key handling:** environment-only, or also UI-entered session keys?
6. **Persistence:** filesystem `runs/` + in-memory checkpointer, or SQLite/Postgres from the start?
7. **Repository hygiene:** keep `dist/index.html` committed, and add `.gitignore`, CI and a LICENSE file?

---

## Appendix A — verified facts (2026-12-03)

- `deepagents@1.17.1`, MIT. Peer dependencies: `langchain@^1.6.4`, `@langchain/core@^1.3.7`, `@langchain/langgraph@^1.6.1`, `@langchain/langgraph-checkpoint@^1.2.0`, `@langchain/langgraph-sdk@^1.9.23 || ^2.0.1`, `langsmith@>=0.11.0 <1.0.0`; optional `@langchain/openai@^1.6.3`, `@langchain/anthropic@^1.5.13`.
- Latest on npm: `langchain@1.6.10`, `@langchain/langgraph@1.7.7`, `@langchain/openai@1.8.6`, `@langchain/anthropic@1.6.7`, `@langchain/google-genai@2.3.8`, `@langchain/ollama@1.3.1`, `@langchain/langgraph-checkpoint-sqlite@1.1.1`, `@langchain/langgraph-checkpoint-postgres@1.2.0`.
- `createDeepAgent` default model: `anthropic:claude-sonnet-4-6`. Model strings are resolved by `initChatModel` inside LangChain's agent node.
- `ChatOpenAI` accepts `model`, `apiKey`, `temperature`, `maxTokens`, `timeout`, `maxRetries`, `useResponsesApi`, and `configuration` (OpenAI SDK `ClientOptions`, e.g. `baseURL`, `defaultHeaders`).
- Sub-agents: `SubAgent` `{ name, description, systemPrompt, tools, model, middleware, skills, responseFormat, permissions, interruptOn, mode }`; `CompiledSubAgent` `{ name, description, runnable, mode }`; `AsyncSubAgent` `{ graphId }`. `files` state is shared with sub-agents.
- HITL: `interruptOn` requires a checkpointer and `configurable.thread_id`; resume with `new Command({ resume: { decisions: [{ type: "approve" | "reject" }] } })`.
- Streaming: `[namespace, mode, data]` with `streamMode: ["updates", "messages", "custom"]` and `subgraphs: true`; sub-agent namespaces contain `tools:<id>` segments.
- Harness profiles: `createHarnessProfile` / `registerHarnessProfile("provider[:model]", …)` can disable the auto-added general-purpose sub-agent and exclude tools or middleware.
- Entrypoints: `deepagents` (Node, full API), `deepagents/browser` (no Node-only exports), `deepagents/node`.

## Appendix B — other improvements worth folding in

- Add `.gitignore`, `.env.example`, `engines` and a LICENSE file (`package.json` declares ISC but no license file exists).
- Add a GitHub Actions workflow that runs `npm test`.
- Decide whether `dist/` stays committed (single-file demo convenience vs. artifact hygiene).
- Give `serve.mjs` a `/healthz` route and, in development, a proxy for `/api`.
- The UI is English while the domain content is Indonesian — consider a language toggle.
- Accessibility: keyboard focus order for the panels and `aria-live` for the log.


---

## 11. Implementation — Phase 4 (gates) and Phase 5 (artifacts)

Both phases are implemented as an offline-testable runtime, API and console page.

### 11.1 Gate model and checkpointing

- **States** (`lib/server/agents/schemas.ts`): `GateStatusSchema = pending | awaiting_approval | approved | rejected`; `GateState` carries `id`, `name`, `phaseId`, `attempt`, `criteria`, `requires`, `openedAt`, `decidedAt`, `decision`, `reviewedAttempt` and an append-only `history`. `RunStatusSchema` gains `awaiting_approval` and `rejected`, and `RunMetadataSchema` gains `gates`, `phases`, `stepIndex`, `currentGateId`, `autoApprove`, `maxGateAttempts` and `checkpoints`.
- **Plan** (`gates.ts`): built from the same ids as `workflow.ts` — phases `intake → requirements [G1] → design [G2] → iteration-n [G3.n] → release [G4]`.
- **Graph** (`run-graph.ts`): a `StateGraph` whose phase nodes call `runPhase` (the DeepAgents hierarchy) and whose gate nodes call LangGraph `interrupt()` with a `GateInterruptPayload`. It is compiled with a checkpointer and invoked under `thread_id = runId`; an operator decision resumes with `Command({ resume: { decision, reviewer, note, at } })`.
- **Rejections**: the gate routes back to its phase while `attempt <= maxGateAttempts`; the last review may not be rejected and ends the graph in a `fail` node, which the runner persists as `status: failed` with the rejection preserved.
- **Restart safety**: `run.json` is the source of truth. If a decision arrives with no live checkpoint (CLI process, dev-server restart), the runner re-compiles the graph with `entry` = the next phase and `predecided` = the recorded decisions, so no earlier gate is reviewed twice.

### 11.2 Artifacts and playbook

- `artifacts.ts` collects every `artifacts/**/*.json`, validates it with the zod union and reports per-kind presence, invalid files and a `complete` flag.
- Each phase prompt names the artifacts it must persist. A phase that returns without its required artifacts gets a schema-valid **baseline** labeled `provenance: "baseline"`, so partially executed runs still produce a playbook — with the provenance recorded in the JSON and the trace (`artifact_synthesized`).
- `playbook.ts` renders `PLAYBOOK.md`, a Gherkin `.feature`, a Playwright `.spec.js` and `playwright.config.js`, then reuses `makeZip` from `lib/office/sim/playbook.js` (same store-only ZIP the scripted office exports) to produce the bundle. Files are also persisted to `runs/<runId>/playbook/`.

### 11.3 Health check

`GET /api/health` is a readiness probe returning package versions, `phase: 7`, database migration status (`db`), writable `runs/` store status (`runStore`), test runner mode/availability (`testRunner`), provider circuit breaker snapshots (`circuitBreakers`), and LangSmith status (`langsmith`) with zero secret exposure.
