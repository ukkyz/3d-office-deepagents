# Enterprise Agent Office

A Three.js 3D office that simulates a hierarchical multi-agent harness running a full SDLC for a new or enhanced enterprise IT application.

- 20 agents in 3 tiers (Orchestrator → Leads/PMO → Specialists) walk between 9 rooms, delegate and report via animated packets.
- Submit a request: the agents run Intake → Requirements → Design → [Test(RED) → Build(GREEN) → Verify → Security] × N iterations → Release → Operate, with gates G1, G2, G3.n, G4.
- The **Playbook Keeper** maintains a living markdown playbook (charter, RACI, requirements, ADRs, iteration log, traceability, gates, defects, risks, release, change log).
- Tests are authored *before* implementation: a Gherkin feature and a Playwright spec are generated from the acceptance criteria and grow each iteration. Download the bundle (.zip) and run it against your app with `BASE_URL=... npx playwright test`.

## Run
    npm install
    npm run build      # -> dist/index.html (single self-contained file)
    npm run serve      # http://localhost:4173 (static only: simulated mode)
    npm run dev        # http://localhost:8787 (dist/ + /api, needs tsx)
    npm test           # builds, then runs the Playwright suite (system Chrome or CHROME_PATH)

## AI providers (Phase 1)

One provider binding per agent: provider, model, base URL, key environment variable and temperature.
Open the **AI Providers** tab in the right panel. Resolution per agent: agent override → tier default →
global default → `DEEPAGENTS_MODEL`. The header shows the storage target and each row shows its last probe.

Keys never leave the server: copy `.env.example` to `.env`, export the variables it names, and the API only
reports `configured` plus the last four characters of the key. `POST /api/config/test` runs a one-shot probe
(completion + tool-calling round trip) for a binding and stores the result.

    GET  /api/health   GET /api/config   PUT /api/config   POST /api/config/test   GET /api/agents
    GET  /api/config/export   (or GET /api/config?format=json)   → the same JSON shape as agents.json

Phase 1 stops at configuration: runs still execute on the simulated engine. The agent graph, streaming and
live runs are Phase 2+ of `docs/deepagents-integration-plan.md`.

## Storage

Bindings, the last capability probe per binding and a `config_audit` trail live in a local SQLite database
(`data/office.db` by default), accessed through drizzle-orm and `@libsql/client`. Schema and committed SQL
migrations are in `server/db/`; the server migrates at boot, so `npm run dev` works on a fresh clone.

- `DATABASE_URL` — `file:./data/office.db` by default; `data/` is git-ignored. Turso later means a
  `libsql://` URL plus `TURSO_AUTH_TOKEN`, with no other code change.
- On the first boot with an empty `bindings` table, the server imports `config/agents.json` if it exists,
  otherwise `config/agents.example.json`, and records a `seed`/`import` audit row. It never writes the JSON file.
- Only `apiKeyEnv` variable names are stored. `configured` and `keyHint` are computed from `process.env` at
  read time, so no key material reaches the database or any `/api/*` response.

      npm run db:generate   # regenerate SQL after editing server/db/schema.ts
      npm run db:migrate    # apply committed migrations to DATABASE_URL

## Console (Next.js)

A Next.js app in `web/` provides the operator pages. It proxies `/api/*` to the Hono server, so the
browser only ever talks to port 3000.

    npm run dev:all    # API on 8787 + Next.js console on 3000
    npm run build:web  # production build of the console

- **AI API traces** (`/traces`) — every outbound model call with request headers, request body, response and
  prompt/completion/total tokens. `Authorization` and other key headers are stored as `[redacted]`.
- **3D office editor** (`/office`) — edit room names, positions, colours and agent roles/tiers/reporting lines.
  The 20 agent ids and nine zone ids stay fixed; the layout is stored in the `office_config` table and the
  3D office applies it on load.
- **Context** (`/context`) — Mermaid diagram of how an agent's binding, system prompt, tools and run input
  become one provider request.
- **Workflow** (`/workflow`) — Mermaid diagrams of the delivery lifecycle, its gates, and the Phase 0–7
  integration roadmap.

Set `API_URL` for the console proxy if the API is not on `http://127.0.0.1:8787`.

## Layout
    src/sim/    pure logic: org, nav, analyze (request -> stories), engine (workflow), playbook (md/feature/spec/zip)
    src/view/   Three.js scene, UI, markdown renderer
    server/     TypeScript API: provider catalog, SQLite config store, binding registry, model factory, probe,
                console APIs (traces, office editor, context, workflow)
    server/db/  drizzle schema, committed migrations, client and repository
    web/        Next.js console: AI traces, office editor, context and workflow Mermaid pages
    config/     agents.example.json (committed seed); agents.json is an optional import, never written
    tests/      engine.spec.js (16 logic tests), office.spec.js (5 browser tests),
                providers.spec.js (14 server/API tests), db.spec.js (8 persistence tests),
                console.spec.js (7 console API tests), providers-ui.spec.js (4 browser tests)
