import { Engine } from './sim/engine.js';
import { AGENTS, applyOfficeConfig } from './sim/org.js';
import { OfficeView } from './view/scene.js';
import { UI } from './view/ui.js';

async function boot() {
  // The office layout and roster can be edited from the Next.js console.
  // Static hosting (no /api) falls back to the defaults baked into org.js.
  try {
    const res = await fetch('api/office');
    if (res.ok) {
      const body = await res.json();
      if (body?.ok && body.config) applyOfficeConfig(body.config);
    }
  } catch {
    // offline/static: keep the default office
  }

  const engine = new Engine();
  const app = { speed: 4, speedApply() {} };

  let view = null;
  try {
    view = new OfficeView(document.getElementById('scene'), engine);
  } catch (err) {
    console.warn('WebGL unavailable — running without the 3D view:', err.message);
    document.getElementById('nowebgl').style.display = 'flex';
  }
  const ui = new UI(engine, view, app);

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const simDt = engine.paused ? 0 : dt * app.speed;
    engine.tick(simDt);
    view?.update(dt, simDt);
    ui.tickStatus();
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // Hooks for Playwright and for curious developers.
  window.__sim = {
    engine,
    view,
    ui,
    app,
    agentCount: AGENTS.length,
    fastForward: () => engine.fastForward(),
    agentWorld: (id) => (view ? view.agentWorld(id) : null),
    snapshot: () => ({
      status: engine.status, phase: engine.phase, iteration: engine.iteration, clock: engine.clock, version: engine.version,
      tests: engine.run ? engine.run.tests.map((t) => ({ id: t.id, status: t.status, iter: t.iter })) : [],
      gates: engine.gates.map((g) => ({ id: g.id, result: g.result })),
      packets: view ? view.packetCount : 0,
    }),
  };
  document.body.dataset.ready = '1';
}

boot();