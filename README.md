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

## AI providers (Phase 1)

One provider binding per agent: provider, model, base URL, key environment variable and temperature. Open the **AI Providers** tab in the office's right panel. Resolution per agent: agent override → tier default → global default → `DEEPAGENTS_MODEL`. The header shows the storage target and each row shows its last probe.

Keys never leave the server: copy `.env.example` to `.env`, export the variables it names, and the API only reports `configured` plus the last four characters of the key. `POST /api/config/test` runs a one-shot probe (completion + tool-calling round trip) for a binding and stores the result.

    GET    /api/health                  readiness probe (DB, run store, test runner, circuit breakers, LangSmith)
    POST   /api/auth/login              authenticate operator/viewer; sets httpOnly SameSite=Lax cookie
    POST   /api/auth/logout             clears session cookie
    GET    /api/auth/session            current signed-in session (or unauthenticated)
    GET    /api/config                  providers, sanitized bindings, resolved agents, probes (public for 3D demo)
    PUT    /api/config                  validate and persist bindings (operator)
    GET    /api/config/export           same JSON shape as agents.json (viewer+)
    GET    /api/config?format=json      alias for the export
    POST   /api/config/test             run and persist a capability probe (operator)
    GET    /api/agents                  resolved bindings and the org tree (viewer+)
    GET    /api/office                  saved 3D layout/roster, or defaults (public for 3D demo)
    PUT    /api/office                  validate and persist an edited layout/roster (operator)
    POST   /api/office/reset            restore the shipped layout/roster (operator)
    GET    /api/context?agentId=…       context/request envelope for an agent (viewer+)
    GET    /api/workflow                delivery workflow and integration roadmap (public)
    GET    /api/traces?limit=…          recent AI calls with token usage (viewer+)
    GET    /api/traces/:id              one full trace (viewer+)
    DELETE /api/traces                  clear the trace history (operator)

Phases 4–7 add the gate (human-in-the-loop), artifact/playbook, real test execution, and hardening runtimes. Phase 3 (live SSE streaming into the 3D office) is still on the roadmap in `docs/deepagents-integration-plan.md`; the scripted office engine is untouched and remains the offline demo.

## Delivery runs, gates, tests and hardening (Phases 4–7)

A real run is one LangGraph state machine (`lib/server/agents/run-graph.ts`): every SDLC phase executes through the DeepAgents hierarchy built by `graph.ts`, and each gate node calls `interrupt()`. The runner persists each phase and gate transition to `run.json` + `trace.jsonl`, so a decision is accepted even after a process restart (the graph is rebuilt from the persisted phase index).

    runs/<runId>/
      run.json                  run status, gates, phases, checkpoints, budget, usage, cancellation
      trace.jsonl               append-only event log (key material redacted)
      artifacts/*.json          validated SDLC artifacts (see CORE_ARTIFACT_KINDS in schemas.ts)
      tests/*.json              persisted test execution records (Phase 6)
      playbook/                 PLAYBOOK.md, *.feature, *.spec.js, playwright.config.js, bundle.zip

Gate ids mirror the delivery workflow: `G1` Requirements Review, `G2` Design Review, `G3.<n>` Iteration Exit, `G4` Go / No-Go. A rejection sends the phase back to rework while the review budget (`--max-gate-attempts`, default 3) lasts; exhausting it fails the run cleanly. Unresolved `critical` or `high` findings in `security-findings` block `G3.n` and `G4` approval (`409 SECURITY_BLOCKED`).

    GET    /api/runs                          list runs (viewer+)
    POST   /api/runs                          start a delivery run (operator)
    GET    /api/runs/:id                      run metadata, gates, diagnostics, testRuns, trace tail (viewer+)
    POST   /api/runs/:id/gate                 approve/reject gate using authenticated reviewer identity (operator)
    POST   /api/runs/:id/cancel               cancel active/paused run and kill active test processes (operator)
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
- Only `apiKeyEnv` variable names are stored. `configured` and `keyHint` are computed from `process.env` at read time, so no key material reaches the database or any `/api/*` response.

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
