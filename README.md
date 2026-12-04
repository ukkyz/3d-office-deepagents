# Enterprise Agent Office

A Three.js 3D office and a Next.js operations console for a hierarchical multi-agent harness that runs a full SDLC for a new or enhanced enterprise IT application.

- 20 agents in 3 tiers (Orchestrator → Leads/PMO → Specialists) walk between 9 rooms, delegate and report via animated packets.
- Submit a request: the agents run Intake → Requirements → Design → [Test(RED) → Build(GREEN) → Verify → Security] × N iterations → Release → Operate, with gates G1, G2, G3.n and G4.
- The **Playbook Keeper** maintains a living markdown playbook (charter, RACI, requirements, ADRs, iteration log, traceability, gates, defects, risks, release and change log).
- Tests are authored *before* implementation: a Gherkin feature and a Playwright spec are generated from the acceptance criteria and grow each iteration. Download the bundle (.zip) and run it against your app with `BASE_URL=... npx playwright test`.
- **Real runs pause at gates** (Phase 4): G1 Requirements, G2 Design, G3.n Iteration exit and G4 Go/No-Go are human-in-the-loop checkpoints backed by LangGraph `interrupt()` + a checkpointer. Operators approve or reject from `/runs`, the API or the CLI.
- **Every real run produces artifacts** (Phase 5): `requirements`, `acceptance-criteria`, `architecture`, `test-results`, `security-findings` and `phase-output` land validated in `runs/<runId>/artifacts/`, and a playbook generator renders `PLAYBOOK.md`, a `.feature`, a Playwright `.spec.js` and a downloadable ZIP bundle.

## Run

    npm install
    npm run dev        # Next.js dev server on http://localhost:3000
    npm run build      # production build
    npm start          # serve the production build on port 3000
    npm run typecheck  # TypeScript over the app, route handlers and server services
    npm test           # production build + Playwright suite

Open:

- `/` — the interactive 3D office.
- `/console` — links to AI traces, the office editor, context construction and workflow diagrams.
- `/api/*` — same-origin Next.js route handlers; there is no separate API process.

The Playwright config starts `npm start` and uses `CHROME_PATH`, a system Chrome/Chromium when present, or Playwright's Chromium. Install a browser with `npx playwright install chromium` if none is available.

## AI providers & security policy (Phases 1 & 8)

Each of the 20 office agents can independently select a model, provider, endpoint, credential reference, runtime options and fallback binding via the **AI Providers** tab (`lib/office/view/ai.js`) or `PUT /api/config`. Resolution order per agent remains:

`agent override → tier default → global default → DEEPAGENTS_MODEL`

### Supported providers & adapters

| Provider ID | Adapter / Package | Auth Modes | Notes |
| --- | --- | --- | --- |
| `openai` | Native `@langchain/openai` (`ChatOpenAI`) | `env` | Supports `responsesApi`, `maxTokens`, `temperature`, `baseUrl`, `headers`, `headerSecrets`. |
| `openai-compatible` | `@langchain/openai` (`ChatOpenAI`) | `env`, `none` | Requires `baseUrl`. Includes tested presets: `openrouter`, `together`, `fireworks`, `groq`, `deepseek`, `cerebras`. |
| `anthropic` | Native `@langchain/anthropic` (`ChatAnthropic`) | `env` | Native Claude Messages SDK (`ANTHROPIC_API_KEY`). |
| `google` | Native `@langchain/google-genai` (`ChatGoogleGenerativeAI`) | `env` | Native Gemini SDK (`GOOGLE_API_KEY`); supports `apiVersion` and `baseUrl`. |
| `ollama` | Native `@langchain/ollama` (`ChatOllama`) | `none`, `env` | Keyless local `http://localhost:11434` when `DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true`, or `env` bearer token for remote proxies. |
| `custom` | `@langchain/openai` (`ChatOpenAI`) | `env`, `none` | Self-hosted or enterprise gateway speaking the **OpenAI Chat Completions (`/v1/chat/completions`) + tool-calling protocol**. Arbitrary non-OpenAI API schemas are not supported without a dedicated native adapter. |
| `azure-openai` | Native `@langchain/openai` (`AzureChatOpenAI`) | `env` | Requires `azureDeployment`, `baseUrl` or `azureInstanceName`, and `apiVersion` (default `2024-10-21`). |
| `aws-bedrock` | Native `@langchain/aws` (`ChatBedrockConverse`) | `aws-chain`, `env` | Requires `awsRegion` (or `AWS_REGION`/`AWS_DEFAULT_REGION`) and resolves credentials via the standard AWS SDK credential chain (`AWS_ACCESS_KEY_ID`+`AWS_SECRET_ACCESS_KEY`, `AWS_PROFILE`, IRSA/ECS task roles) or `AWS_BEARER_TOKEN_BEDROCK`. |

### Credentials, secret headers & outbound SSRF policy

- **Server-side credentials only**: Bindings store variable names (`apiKeyEnv`, `headerSecrets`) or `authMode` (`env`, `none`, `aws-chain`), never raw secrets. In-process model clients are cached using an HMAC-SHA256 digest over full resolved secret material so keys with matching length and suffix never collide.
- **Header audit & legacy migration**: Literal `headers` may hold non-secret metadata only (e.g. `{"X-Client-App": "office"}`). Submitting secret-bearing header names (`Authorization`, `x-api-key`, `api-key`, `Cookie`, etc.) or token-shaped values in `headers` is rejected with `400`; reference an env var in `headerSecrets` instead (e.g. `{"X-Gateway-Token": "CORP_GW_TOKEN"}`). Pre-Phase-8 SQLite rows containing literal `${ENV_VAR}` placeholders in `headers` are migrated to `headerSecrets` on load, and literal secrets in `headers` are stripped with a warning.
- **Outbound URL & SSRF policy (`lib/server/llm/url-policy.ts`)**:
  - Cloud metadata endpoints (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`, IPv4-mapped metadata, `metadata.google.internal`) and link-local ranges are **permanently blocked**.
  - Remote model endpoints must use `https://` (`TLS_REQUIRED`), enforce per-request timeouts (`DEEPAGENTS_ENDPOINT_TIMEOUT_MS`, default `120000`) and streaming response byte caps (`DEEPAGENTS_MAX_RESPONSE_BYTES`, default `10485760`), and validate DNS A/AAAA records plus manual HTTP redirects against DNS rebinding.
  - Loopback (`127.0.0.1`, `::1`, `localhost`) and RFC1918/ULA private addresses are blocked by default; operators opt in explicitly via `DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true`, `DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true`, or `DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS`.

    GET    /api/health                  readiness probe (DB, run store, test runner, circuit breakers, LangSmith)
    POST   /api/auth/login              authenticate operator/viewer; sets httpOnly SameSite=Lax cookie
    POST   /api/auth/logout             clears session cookie
    GET    /api/auth/session            current signed-in session (or unauthenticated)
    GET    /api/config                  providers, presets, endpointPolicy, sanitized bindings, statuses, probes (public for 3D demo)
    PUT    /api/config                  validate and persist bindings (operator)
    GET    /api/config/export           sanitized export JSON shape (viewer+)
    GET    /api/config?format=json      authenticated alias for export (viewer+)
    POST   /api/config/test             run and persist a capability probe (operator)
    GET    /api/agents                  resolved bindings and the org tree (viewer+)
    GET    /api/office                  saved 3D layout/roster, or defaults (public for 3D demo)
    PUT    /api/office                  validate and persist an edited layout/roster (operator)
    POST   /api/office/reset            restore the shipped layout/roster (operator)
    GET    /api/context?agent=…         context/request envelope for an agent (viewer+)
    GET    /api/workflow                delivery workflow and integration roadmap (public)
    GET    /api/traces?limit=…          recent AI calls with token usage (viewer+)
    GET    /api/traces/:id              one full trace (viewer+)
    DELETE /api/traces                  clear the trace history (operator)

## Live 3D office streaming & SSE (Phase 9)

- **Scripted mode stays default; Live AI is opt-in**: Opening `/` starts in deterministic **Simulated** mode (`Engine`). Once at least one agent binding is configured, operators can toggle **Live AI** in the left panel (`LiveDriver`, `lib/office/sim/live-driver.js`) to launch real DeepAgents runs (`POST /api/runs` with `async: true` → `202 Accepted`) and approve/reject War Room gates live in the 3D scene.
- **DeepAgents subgraph streaming & normalization (`lib/server/agents/events.ts`)**: `phases.ts` streams `["updates", "messages", "custom"]` with `subgraphs: true` through `StreamChunkNormalizer`. Events use versioned envelope `version: "1.0"` (`runId`, monotonic `seq`, `ts`, `type`, `phaseId`, `agentId`, `parentAgentId`, `namespace`, redacted `payload`). `agentId` is populated **only** when determinable as a known `org.js` office agent; unknown subgraph/middleware namespaces emit `agentId: null` rather than inventing an identity. Prompts, file contents, raw tool arguments, and credentials are never emitted.
- **Authenticated SSE endpoint (`GET /api/runs/:id/events`)**:
  - Protected by `guardViewer` (`viewer` or `operator`).
  - Retains a bounded per-run ring buffer (`DEEPAGENTS_SSE_RETENTION_EVENTS`, default `500`) mirrored to `runs/<runId>/events.jsonl`.
  - Supports reconnect/replay via `Last-Event-ID` (or `?afterSeq=`). If the requested sequence predates the retention window, or if a slow client overflows its per-connection queue (`DEEPAGENTS_SSE_CLIENT_BUFFER`, default `128`), the server emits an explicit `stream.gap` event so `LiveDriver` resynchronizes run/gate state via `GET /api/runs/:id`.
  - Cleans up subscriber queues and heartbeat timers (`DEEPAGENTS_SSE_HEARTBEAT_MS`, default `15000`) immediately on disconnect or terminal run events (`run.completed`, `run.failed`, `run.cancelled`).
- **Recovery boundary (Phase 9 vs Phase 10)**: SSE event replay (`events.jsonl`) provides **UI stream continuity** across transient network disconnects—it is **not** durable in-flight inner-agent checkpointing (Phase 10). If the server process restarts mid-phase, runs still recover from the last completed phase/gate boundary recorded in `run.json`.

## Delivery runs, gates, tests and hardening (Phases 4–7)

A real run is one LangGraph state machine (`lib/server/agents/run-graph.ts`): every SDLC phase executes through the DeepAgents hierarchy built by `graph.ts`, and each gate node calls `interrupt()`. The runner persists each phase and gate transition to `run.json` + `trace.jsonl`, so a decision is accepted even after a process restart (the graph is rebuilt from the persisted phase index).

    runs/<runId>/
      run.json                  run status, gates, phases, checkpoints, budget, usage, cancellation
      trace.jsonl               append-only event log (key material redacted)
      events.jsonl              bounded redacted SSE replay log (Phase 9 UI stream continuity)
      artifacts/*.json          validated SDLC artifacts (see CORE_ARTIFACT_KINDS in schemas.ts)
      tests/*.json              persisted test execution records (Phase 6)
      playbook/                 PLAYBOOK.md, *.feature, *.spec.js, playwright.config.js, bundle.zip

Gate ids mirror the delivery workflow: `G1` Requirements Review, `G2` Design Review, `G3.<n>` Iteration Exit, `G4` Go / No-Go. A rejection sends the phase back to rework while the review budget (`--max-gate-attempts`, default 3) lasts; exhausting it fails the run cleanly. Unresolved `critical` or `high` findings in `security-findings` block `G3.n` and `G4` approval (`409 SECURITY_BLOCKED`).

    GET    /api/runs                          list runs (viewer+)
    POST   /api/runs                          start a delivery run; pass {"async":true} for 202 + SSE streaming (operator)
    GET    /api/runs/:id                      run metadata, gates, diagnostics, testRuns, trace tail (viewer+)
    GET    /api/runs/:id/events               authenticated SSE stream with Last-Event-ID replay & stream.gap (viewer+)
    POST   /api/runs/:id/gate                 approve/reject gate ({"async":true} returns 202 while resuming) (operator)
    POST   /api/runs/:id/cancel               cancel active/paused run, emit run.cancelled, kill active tests (operator)
    POST   /api/runs/:id/tests                queue Playwright test execution (`202` with `testRunId`, `409` if in flight) (operator)
    GET    /api/runs/:id/tests                list test execution records for a run (viewer+)
    GET    /api/runs/:id/tests/:testRunId     inspect a single test execution record (viewer+)
    GET    /api/runs/:id/artifacts            validated artifacts + rendered PLAYBOOK/feature/spec (viewer+)
    GET    /api/runs/:id/bundle               ZIP (PLAYBOOK.md, Gherkin, Playwright spec + config, manifest) (viewer+)

### Real test execution (Phase 6)

- `TestRunner` (`lib/server/agents/test-runner.ts`) supports `off` (default), `local` (`DEEPAGENTS_TEST_EXECUTION=local` + `DEEPAGENTS_TEST_ALLOWED_URLS` allowlist), and `docker` (`--network none --read-only` + pinned `mcr.microsoft.com/playwright:v1.58.0-noble` + read-only workspace mount).
- `run_tests` tool is bound exclusively to QA agents (`qori`, `tari`, `fajar`) and writes no artifacts directly.
- Iteration phases execute RED (before implementation) and GREEN (after build), persisting `test-results-<n>.json` with `tddVerified: true` only when RED failures precede GREEN passes, and degrading honestly to `provenance: "execution unavailable"` (`tddVerified: false`) when execution is disabled or unavailable.

### Hardening & deployment (Phase 7)

- **Auth & RBAC (`lib/server/auth.ts`)**: `scrypt`-hashed credentials (`DEEPAGENTS_ADMIN_USER`/`DEEPAGENTS_ADMIN_PASSWORD_HASH` for `operator`, `DEEPAGENTS_VIEWER_*` for `viewer`), HMAC-signed `httpOnly` `SameSite=Lax` cookies (`Secure` on HTTPS/prod). The `/` scripted 3D office demo and `/api/health` remain publicly readable; `/console`, `/runs`, `/traces`, `/office`, `/context`, `/workflow` and protected APIs require authentication.
- **Rate limiting (`lib/server/rate-limit.ts`)**: sliding-window per-session and global limits on mutating routes returning `429` + `Retry-After`.
- **Budgets & cancellation (`lib/server/agents/budget.ts`)**: `RunBudgetAccountant` enforces `maxModelCalls`, `maxToolCalls`, `maxWallClockMs`, `maxTokens`, and `maxCostUsd`, plus per-phase timeouts and explicit LangGraph `recursionLimit`.
- **Model resilience (`lib/server/llm/resilience.ts`)**: optional per-agent `fallback` binding with bounded backoff retries, traceable fallback switching (`model_fallback_switch`), sanitized errors, and per-provider circuit breakers surfaced on `/api/health`.
- **Observability (`lib/server/observability.ts`)**: `LANGSMITH_TRACING` is off by default; structured JSON logs redact all provider, session, and LangSmith secrets.
- **Containers & CI**: see `Dockerfile` (multi-stage Node 22, non-root `node` user, `runs/` & `data/` volumes, `HEALTHCHECK`), `docker-compose.yml`, and `.github/workflows/ci.yml`.

No key material reaches `run.json`, `trace.jsonl`, artifacts, logs, API responses or the ZIP; errors are redacted before they are persisted or thrown.

### CLI

    npm run agent -- "e-Faktur tax invoice module" --iterations 2     # pauses at G1
    npm run agent -- approve <runId> G1 --note "scope frozen" --reviewer "product.owner"
    npm run agent -- reject  <runId> G2 --note "NFRs incomplete"
    npm run agent -- tests   <runId> --grep @G3.1 [--json]
    npm run agent -- cancel  <runId> --note "superseded" [--json]
    npm run agent -- "Demo request" --auto-approve                    # headless: every gate auto-approved
    npm run agent -- list [--status awaiting_approval] [--json]
    npm run agent -- status <runId> [--json]
    npm run agent -- bundle <runId> [--out ./dist]

`--auto-approve` records each gate with the `auto-approve` reviewer, so an unattended demo still leaves a complete gate register. `DEEPAGENTS_RUNS_DIR` relocates the run store (tests and CI use a temporary directory).

## Storage

Provider bindings, capability probes, the configuration audit trail, AI traces and the edited office layout live in SQLite (`data/office.db` by default), accessed through drizzle-orm and `@libsql/client`. The Drizzle schema and committed SQL migrations are in `lib/server/db/`; the route handlers migrate on first use, so `npm run dev` works on a fresh clone.

- `DATABASE_URL` — `file:./data/office.db` by default; `data/` is git-ignored. Turso works through a `libsql://` URL plus `TURSO_AUTH_TOKEN`.
- On first use of an empty `bindings` table, the app imports `config/agents.json` if it exists, otherwise `config/agents.example.json`, and records a `seed`/`import` audit row. It never writes the JSON file.
- Only non-secret references (`apiKeyEnv`, `headerSecrets`, `authMode`) are stored. `configured` and `keyHint` are computed from `process.env` and active endpoint policy at read time, so no key material reaches the database or any `/api/*` response.
- **SQLite migration & rollback**: Phase 8 adds 9 nullable columns (`preset`, `auth_mode`, `header_secrets`, `azure_deployment`, `azure_instance_name`, `api_version`, `aws_region`, `aws_profile`, `aws_inference_profile`) to `bindings` (`lib/server/db/migrations/20261204063724_useful_hitman/migration.sql`). Before upgrading a production database, back up `data/office.db` (e.g. `cp data/office.db data/office.db.bak`) and/or export sanitized bindings via `GET /api/config/export`. Because all Phase 8 columns are nullable and additive, rolling back restores `data/office.db.bak` (or re-imports standard bindings for the original 6 provider IDs).

      npm run db:generate   # regenerate SQL after editing lib/server/db/schema.ts
      npm run db:migrate    # apply committed migrations to DATABASE_URL

## Console (Next.js)

The console pages and the 3D office are one Next.js App Router application and share the same API routes:

- **AI API traces** (`/traces`) — every outbound model call with request headers, request body, response and prompt/completion/total tokens. Authorization and other key headers are stored as `[redacted]`.
- **3D office editor** (`/office`) — edit room names, positions, colours and agent roles/tiers/reporting lines. The 20 agent ids and nine zone ids stay fixed; the layout is stored in `office_config`, applied server-side and loaded by the 3D office.
- **Context** (`/context`) — Mermaid diagram of how an agent's binding, system prompt, tools and run input become one provider request.
- **Runs & gates** (`/runs`) — every real run with its gate register. Approve or reject a pending gate (reviewer + note), inspect each artifact, preview the generated `PLAYBOOK.md`, Gherkin and Playwright spec, follow the phase log and trace, and download the ZIP bundle.
- **Workflow** (`/workflow`) — Mermaid diagrams of the delivery lifecycle, its gates, and the Phase 0–7 integration roadmap.

## Layout

    app/(office)/       Next.js page and scoped styles for the Three.js office
    app/(console)/      console dashboard, traces, office editor, context and workflow pages
    app/api/            Next.js route handlers for all service endpoints
    components/         shared React components (navigation, Mermaid renderer)
    lib/office/sim/     pure browser-safe simulation: org, nav, analysis, engine, playbook, ZIP
    lib/office/view/    Three.js scene, command-center UI, provider panel, markdown renderer
    lib/server/         server-only config, context, provider registry/factory/probe, tracing, workflow
    lib/server/agents/  run controller, gated LangGraph, gate plan, DeepAgents hierarchy, artifacts, playbook, CLI
    lib/server/db/      Drizzle schema, migrations, client, repository and migration CLI
    config/             agents.example.json (committed seed); agents.json is an optional import
    tests/              Playwright API/logic specs and browser tests for the office, providers and runs
    docs/               Deep Agents integration roadmap (historical plan plus future phases)
