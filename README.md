# Enterprise Agent Office

A Three.js 3D office and a Next.js operations console for a hierarchical multi-agent harness that runs a full SDLC for a new or enhanced enterprise IT application.

- 20 agents in 3 tiers (Orchestrator → Leads/PMO → Specialists) walk between 9 rooms, delegate and report via animated packets.
- Submit a request: the agents run Intake → Requirements → Design → [Test(RED) → Build(GREEN) → Verify → Security] × N iterations → Release → Operate, with gates G1, G2, G3.n and G4.
- The **Playbook Keeper** maintains a living markdown playbook (charter, RACI, requirements, ADRs, iteration log, traceability, gates, defects, risks, release and change log).
- Tests are authored *before* implementation: a Gherkin feature and a Playwright spec are generated from the acceptance criteria and grow each iteration. Download the bundle (.zip) and run it against your app with `BASE_URL=... npx playwright test`.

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

    GET    /api/health                  liveness, package versions, database status
    GET    /api/config                  providers, bindings, resolved agents, probes
    PUT    /api/config                  validate and persist bindings
    GET    /api/config/export           same JSON shape as agents.json
    GET    /api/config?format=json      alias for the export
    POST   /api/config/test             run and persist a capability probe
    GET    /api/agents                  resolved bindings and the org tree
    GET    /api/office                  saved 3D layout/roster, or defaults
    PUT    /api/office                  validate and persist an edited layout/roster
    POST   /api/office/reset            restore the shipped layout/roster
    GET    /api/context?agentId=…       context/request envelope for an agent
    GET    /api/workflow                delivery workflow and integration roadmap
    GET    /api/traces?limit=…          recent AI calls with token usage
    GET    /api/traces/:id              one full trace
    DELETE /api/traces                  clear the trace history

Phase 1 stops at configuration: runs still execute on the simulated engine. The agent graph, streaming and live runs are Phase 2+ of `docs/deepagents-integration-plan.md`.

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
- **Workflow** (`/workflow`) — Mermaid diagrams of the delivery lifecycle, its gates, and the Phase 0–7 integration roadmap.

## Layout

    app/(office)/       Next.js page and scoped styles for the Three.js office
    app/(console)/      console dashboard, traces, office editor, context and workflow pages
    app/api/            Next.js route handlers for all service endpoints
    components/         shared React components (navigation, Mermaid renderer)
    lib/office/sim/     pure browser-safe simulation: org, nav, analysis, engine, playbook, ZIP
    lib/office/view/    Three.js scene, command-center UI, provider panel, markdown renderer
    lib/server/         server-only config, context, provider registry/factory/probe, tracing, workflow
    lib/server/db/      Drizzle schema, migrations, client, repository and migration CLI
    config/             agents.example.json (committed seed); agents.json is an optional import
    tests/              Playwright API/logic specs and browser tests for the office and providers
    docs/               Deep Agents integration roadmap (historical plan plus future phases)
