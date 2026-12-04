import { Engine } from './sim/engine.js';
import { AGENTS, applyOfficeConfig } from './sim/org.js';
import { OfficeView } from './view/scene.js';
import { UI } from './view/ui.js';

let active = null;
let generation = 0;

/** Stops the animation loop and releases the WebGL view when the route unmounts. */
export function shutdown() {
  generation += 1;
  const current = active;
  active = null;
  current?.dispose();
  delete window.__sim;
  delete document.body.dataset.ready;
}

export async function boot() {
  shutdown();
  const gen = generation;

  // The office layout and roster can be edited from the Next.js console.
  try {
    const res = await fetch('/api/office');
    if (res.ok) {
      const body = await res.json();
      if (body?.ok && body.config) applyOfficeConfig(body.config);
    }
  } catch {
    // offline/static: keep the default office
  }

  if (gen !== generation) return;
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
  let raf = 0;
  let stopped = false;
  function frame(now) {
    if (stopped) return;
    const dt = Math.min(0.1, (now - last) / 1000);
    last = now;
    const simDt = engine.paused ? 0 : dt * app.speed;
    engine.tick(simDt);
    view?.update(dt, simDt);
    ui.tickStatus();
    raf = requestAnimationFrame(frame);
  }
  raf = requestAnimationFrame(frame);

  // Hooks for Playwright and for curious developers.
  window.__sim = {
    engine,
    view,
    ui,
    liveDriver: ui.liveDriver,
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
  active = {
    dispose() {
      stopped = true;
      cancelAnimationFrame(raf);
      ui.dispose?.();
      view?.dispose();
    },
  };
}
