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
Open the **AI Providers** tab in the right panel, or edit `config/agents.json` (the committed template is
`config/agents.example.json`). Resolution per agent: agent override → tier default → global default → `DEEPAGENTS_MODEL`.

Keys never leave the server: copy `.env.example` to `.env`, export the variables it names, and the API only
reports `configured` plus the last four characters of the key. `POST /api/config/test` runs a one-shot probe
(completion + tool-calling round trip) for a binding.

    GET  /api/health   GET /api/config   PUT /api/config   POST /api/config/test   GET /api/agents

Phase 1 stops at configuration: runs still execute on the simulated engine. The agent graph, streaming and
live runs are Phase 2+ of `docs/deepagents-integration-plan.md`.

## Layout
    src/sim/    pure logic: org, nav, analyze (request -> stories), engine (workflow), playbook (md/feature/spec/zip)
    src/view/   Three.js scene, UI, markdown renderer
    server/     TypeScript API: provider catalog, config store, binding registry, model factory, probe
    config/     agents.example.json (committed template); agents.json is written at runtime and ignored
    tests/      engine.spec.js (16 logic tests), office.spec.js (5 browser tests),
                providers.spec.js (14 server/API tests), providers-ui.spec.js (4 browser tests)
