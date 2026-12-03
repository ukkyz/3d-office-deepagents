# Enterprise Agent Office

A Three.js 3D office that simulates a hierarchical multi-agent harness running a full SDLC for a new or enhanced enterprise IT application.

- 20 agents in 3 tiers (Orchestrator → Leads/PMO → Specialists) walk between 9 rooms, delegate and report via animated packets.
- Submit a request: the agents run Intake → Requirements → Design → [Test(RED) → Build(GREEN) → Verify → Security] × N iterations → Release → Operate, with gates G1, G2, G3.n, G4.
- The **Playbook Keeper** maintains a living markdown playbook (charter, RACI, requirements, ADRs, iteration log, traceability, gates, defects, risks, release, change log).
- Tests are authored *before* implementation: a Gherkin feature and a Playwright spec are generated from the acceptance criteria and grow each iteration. Download the bundle (.zip) and run it against your app with `BASE_URL=... npx playwright test`.

## Run
    npm install
    npm run build      # -> dist/index.html (single self-contained file)
    npm run serve      # http://localhost:4173
    npm test           # builds, then runs the Playwright suite (system Chrome or CHROME_PATH)

## Layout
    src/sim/    pure logic: org, nav, analyze (request -> stories), engine (workflow), playbook (md/feature/spec/zip)
    src/view/   Three.js scene, UI, markdown renderer
    tests/      engine.spec.js (16 logic tests), office.spec.js (5 browser tests)
