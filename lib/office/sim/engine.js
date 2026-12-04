// Deterministic multi-agent SDLC engine. No rendering code in here.
import { AGENTS, AGENT_BY_ID, warSeat, lobbySlot } from './org.js';
import { route } from './nav.js';
import { analyze } from './analyze.js';
import { hashStr, mulberry32 } from './rng.js';
import { buildPlaybook, buildFeature, buildSpec, buildConfig } from './playbook.js';

const WALK = 5.0; // metres per simulated second

export const PHASES = [
  { id: 'intake', name: 'Intake', loop: false },
  { id: 'requirements', name: 'Requirements', loop: false },
  { id: 'design', name: 'Design', loop: false },
  { id: 'test', name: 'Test (RED)', loop: true },
  { id: 'build', name: 'Build (GREEN)', loop: true },
  { id: 'verify', name: 'Verify', loop: true },
  { id: 'security', name: 'Security', loop: true },
  { id: 'release', name: 'Release', loop: false },
  { id: 'operate', name: 'Operate', loop: false },
];

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const T = (a, text, dur, o = {}) => ({ a, text, dur, ...o });
const S = (phase, title, tasks, extra = {}) => ({ phase, title, tasks, ...extra });
const M = (phase, title, who, text, dur, extra = {}) =>
  S(phase, title, who.map((a) => T(a, text, dur, { go: 'war' })), { meeting: true, ...extra });

export class Engine {
  constructor(opts = {}) {
    this.today = opts.today ?? new Date().toISOString().slice(0, 10);
    this.handlers = {};
    this.reset();
  }

  on(evt, fn) {
    (this.handlers[evt] ||= []).push(fn);
    return () => (this.handlers[evt] = this.handlers[evt].filter((f) => f !== fn));
  }
  emit(evt, payload) {
    (this.handlers[evt] || []).forEach((f) => f(payload));
  }

  reset() {
    this.clock = 0;
    this.status = 'idle'; // idle | running | complete
    this.paused = false;
    this.run = null;
    this.phase = null;
    this.iteration = 0;
    this.logs = [];
    this.gates = [];
    this.activeGate = null;
    this.stage = null;
    this.gen = null;
    this.unlocked = new Set();
    this.changelog = [];
    this.markdown = '';
    this.version = 'v0.0';
    this.authoredIter = 0;
    this.artSeq = 0;
    this.agents = AGENTS.map((def) => ({
      id: def.id, def, pos: [...def.home.pos], heading: def.home.facing, room: def.zone,
      seated: true, state: 'idle', bubble: '', path: [], dest: def.home, pending: null, destRoom: def.zone, produced: 0,
    }));
    this.agentMap = Object.fromEntries(this.agents.map((a) => [a.id, a]));
    this.emit('reset');
    this.emit('status', this.status);
  }

  /* ------------------------------ public control ------------------------------ */
  start(req) {
    if (this.status === 'running') return false;
    const title = String(req.title || '').trim();
    if (!title) return false;
    this.reset();
    const seed = String(req.seed || 'ERP-2026');
    this.rng = mulberry32(hashStr(`${seed}|${title}`));
    const type = req.type === 'enhancement' ? 'enhancement' : 'new';
    const an = analyze({ type, title, details: req.details || '' }, this.rng);

    const nIter = Math.max(1, Math.min(Number(req.iterations) || 2, 3, an.stories.length));
    const per = Math.ceil(an.stories.length / nIter);
    const iterations = [];
    for (let n = 1; n <= nIter; n++) {
      const chunk = an.stories.slice((n - 1) * per, n * per);
      if (!chunk.length) break;
      chunk.forEach((s) => (s.iter = n));
      iterations.push({ n, storyIds: chunk.map((s) => s.id), status: 'planned', steps: {} });
    }
    const tests = [];
    for (const s of an.stories) for (const a of s.acs) tests.push({ id: a.tc, ac: a.id, story: s.id, iter: s.iter, title: a.t, status: 'planned' });

    this.run = {
      id: 'RUN-' + hashStr(`${seed}|${title}|${type}`).toString(16).toUpperCase().padStart(8, '0').slice(0, 6),
      type, title, details: req.details || '', seed, inject: req.inject !== false, date: this.today,
      ...an, iterations, tests, defects: [], artifacts: [],
      release: { plan: false, pipeline: false, staging: false, smoke: false, gonogo: false, prod: false },
    };
    this.status = 'running';
    this.gen = this.workflow();
    this.emit('status', this.status);
    this.emit('run', this.run);
    this.log('system', `Request received: “${title}” (${type === 'new' ? 'new application' : 'enhancement'})`, 'system');
    this.nextStage();
    return true;
  }

  pause(v = true) {
    this.paused = v;
    this.emit('pause', v);
  }

  tick(dt) {
    if (this.paused) return;
    let left = dt;
    while (left > 1e-9) {
      const d = Math.min(left, 0.1);
      left -= d;
      this.step(d);
    }
  }

  /** Run synchronously until the request is complete (used by tests and the Skip button). */
  fastForward() {
    let n = 0;
    this.paused = false;
    while (this.status === 'running' && n++ < 60000) this.step(0.1);
    n = 0;
    while (this.agents.some((a) => a.path.length) && n++ < 2000) this.step(0.1);
    this.emit('pause', this.paused);
  }

  /* ------------------------------ stepping ------------------------------ */
  step(d) {
    if (this.status === 'running') this.clock += d;
    this.moveAgents(d);
    if (this.status === 'running' && this.stage) this.advance(d);
  }

  moveAgents(d) {
    for (const ag of this.agents) {
      if (!ag.path.length) continue;
      let budget = WALK * d;
      while (budget > 0 && ag.path.length) {
        const [tx, tz] = ag.path[0];
        const dx = tx - ag.pos[0];
        const dz = tz - ag.pos[1];
        const len = Math.hypot(dx, dz);
        if (len < 1e-6) { ag.path.shift(); continue; }
        ag.heading = Math.atan2(dx, dz);
        if (len <= budget) { ag.pos = [tx, tz]; budget -= len; ag.path.shift(); }
        else { ag.pos = [ag.pos[0] + (dx / len) * budget, ag.pos[1] + (dz / len) * budget]; budget = 0; }
      }
      if (!ag.path.length) {
        ag.room = ag.destRoom;
        ag.pos = [...ag.dest.pos];
        ag.heading = ag.dest.facing;
        ag.seated = !!ag.dest.seated;
        if (ag.pending) {
          const p = ag.pending;
          ag.pending = null;
          this.sendTo(ag, p);
        } else if (ag.state === 'walking') ag.state = 'idle';
      }
    }
  }

  sendTo(ag, dest) {
    if (ag.path.length) { ag.pending = dest; return; }
    ag.pending = null;
    ag.dest = dest;
    ag.destRoom = dest.room;
    if (ag.room === dest.room && dist(ag.pos, dest.pos) < 0.05) {
      if (ag.state === 'walking') ag.state = 'idle';
      return;
    }
    ag.path = ag.room === dest.room ? [[...dest.pos]] : route(ag.room, dest.room, dest.pos);
    ag.seated = false;
    ag.state = 'walking';
  }

  nextStage() {
    const r = this.gen.next();
    if (r.done) return this.finish();
    this.beginStage(r.value);
  }

  beginStage(st) {
    const tasks = st.tasks.map((t) => ({ ...t, remaining: t.dur * (0.92 + this.rng() * 0.16), done: false }));
    this.stage = { ...st, tasks, mode: 'gathering', t0: this.clock };
    if (st.phase !== this.phase) {
      this.phase = st.phase;
      this.emit('phase', { phase: this.phase, iteration: this.iteration });
    }
    let seat = 0;
    const involved = new Set();
    for (const t of tasks) {
      involved.add(t.a);
      const ag = this.agentMap[t.a];
      t.dest = t.go === 'lobby' ? lobbySlot() : t.go === 'war' ? warSeat(seat++) : ag.def.home;
      this.sendTo(ag, t.dest);
    }
    for (const ag of this.agents) if (!involved.has(ag.id)) this.sendTo(ag, ag.def.home);
    this.emit('stage', { title: st.title, phase: st.phase });
  }

  advance(d) {
    const st = this.stage;
    if (st.mode === 'gathering') {
      const ready = st.tasks.every((t) => {
        const ag = this.agentMap[t.a];
        return !ag.path.length && !ag.pending && ag.dest === t.dest;
      });
      if (!ready) return;
      st.mode = 'working';
      if (st.gate) this.emit('gate', st.gate);
      for (const t of st.tasks) {
        const ag = this.agentMap[t.a];
        ag.state = t.go === 'war' ? 'meeting' : 'working';
        ag.bubble = t.text;
        this.log(t.a, t.text, st.meeting ? 'gate' : 'task');
        (t.send || []).forEach((p) => this.packet(t.a, p.to, p.label, 'down'));
      }
      return;
    }
    for (const t of st.tasks) {
      if (t.done) continue;
      t.remaining -= d;
      if (t.remaining <= 0) this.finishTask(t);
    }
    if (st.tasks.every((t) => t.done)) {
      st.mode = 'done';
      this.nextStage();
    }
  }

  finishTask(t) {
    t.done = true;
    const ag = this.agentMap[t.a];
    ag.state = 'idle';
    ag.bubble = '';
    if (t.out) {
      ag.produced++;
      const art = { id: `A-${String(++this.artSeq).padStart(2, '0')}`, name: t.out, owner: t.a, phase: this.stage.phase };
      this.run.artifacts.push(art);
      this.emit('artifact', art);
    }
    (t.report || []).forEach((p) => this.packet(t.a, p.to, p.label, 'up'));
  }

  finish() {
    this.stage = null;
    this.status = 'complete';
    this.phase = 'done';
    this.activeGate = null;
    for (const ag of this.agents) this.sendTo(ag, ag.def.home);
    this.version = 'v1.0';
    this.unlocked.add('operate');
    this.refresh();
    this.log('aria', 'Request closed. Playbook v1.0 archived.', 'system');
    this.emit('phase', { phase: 'done', iteration: this.iteration });
    this.emit('status', this.status);
    this.emit('complete', this.run);
  }

  /* ------------------------------ helpers ------------------------------ */
  log(who, msg, kind = 'info') {
    const a = AGENT_BY_ID[who];
    const e = { t: this.clock, who: a ? a.name : 'System', id: who, role: a ? a.role : 'Harness', msg, kind, phase: this.phase, iter: this.iteration };
    this.logs.push(e);
    this.emit('log', e);
  }

  packet(from, to, label, dir) {
    this.emit('packet', { from, to, label, dir });
    this.log(from, `→ ${AGENT_BY_ID[to].name}: ${label}`, 'msg');
  }

  publish(key, by, what) {
    this.unlocked.add(key);
    this.changelog.push({ v: this.changelog.length + 1, t: this.clock, by, what });
    this.version = `v0.${this.changelog.length}`;
    this.refresh();
    this.log('pandu', `Playbook ${this.version}: ${what}`, 'playbook');
  }

  refresh() {
    if (this.run?.liveMarkdown) {
      this.markdown = this.run.liveMarkdown;
      this.emit('playbook', { version: this.version, markdown: this.markdown });
      return;
    }
    this.markdown = buildPlaybook({
      run: this.run, gates: this.gates, unlocked: this.unlocked, changelog: this.changelog,
      status: this.status, version: this.version,
    });
    this.emit('playbook', { version: this.version, markdown: this.markdown });
  }

  scenario() {
    if (!this.run) return { feature: '', spec: '', config: '' };
    if (this.run.liveScenario) return this.run.liveScenario;
    return {
      feature: buildFeature(this.run, this.authoredIter),
      spec: buildSpec(this.run, this.authoredIter),
      config: buildConfig(),
    };
  }

  setStep(it, key, state, note = '') {
    it.steps[key] = { state, note };
    this.refresh();
    this.emit('iteration', it);
  }

  setTests(list, status) {
    list.forEach((t) => (t.status = status));
    this.refresh();
    this.emit('tests', this.run.tests);
  }

  testReport(list, label) {
    for (const t of list) {
      const ok = t.status === 'green';
      this.log('fajar', `${ok ? '✔' : '✘'} ${t.id}  ${t.title}${t.status === 'red' ? '  [RED – expected]' : t.status === 'failed' ? '  [FAILED]' : ''}`, 'test');
    }
    const c = (s) => list.filter((t) => t.status === s).length;
    this.log('fajar', `Playwright ${label}: ${c('green')} passed, ${c('red') + c('failed')} failed`, 'test');
    this.emit('testrun', { label, passed: c('green'), failed: c('red') + c('failed') });
  }

  openGate(id, name, criteria) {
    const g = { id, name, owner: 'aria', criteria, result: 'in-review', notes: '' };
    this.gates.push(g);
    this.activeGate = g;
    this.refresh();
    return g;
  }
  closeGate(g, result, notes) {
    g.result = result;
    g.notes = notes;
    this.refresh();
    this.emit('gate', g);
    this.log('aria', `Gate ${g.id} ${result.toUpperCase()} — ${notes}`, 'gate');
  }

  /* ------------------------------ the SDLC playbook loop ------------------------------ */
  *workflow() {
    const R = this.run;
    const pick = (arr) => arr[Math.floor(this.rng() * arr.length)];

    /* P1 Intake */
    yield S('intake', 'Service Desk intake', [
      T('aria', 'Collecting the request at the Service Desk', 3, { go: 'lobby', report: [{ to: 'pandu', label: 'Request ticket' }] }),
    ]);
    yield S('intake', 'Charter & triage', [
      T('pandu', 'Opening the playbook and drafting the charter', 5, { out: 'Playbook charter' }),
      T('aria', 'Triage: scope, risk and delivery model', 5, { send: [{ to: 'bima', label: 'Elaborate requirements' }, { to: 'arka', label: R.type === 'new' ? 'Assess feasibility' : 'Assess impact on ERP core' }] }),
    ]);
    this.publish('charter', 'Pandu', 'Charter, organization and RACI published');

    /* P2 Requirements */
    yield S('requirements', 'Discovery', [
      T('bima', 'Scoping the backlog with stakeholders', 6, { send: [{ to: 'ayu', label: 'Elaborate stories' }, { to: 'citra', label: 'Map the process' }] }),
      T('ayu', 'Drafting user stories & acceptance criteria', 9, { out: 'User stories & ACs', report: [{ to: 'bima', label: `${R.stories.length} stories drafted` }] }),
      T('citra', 'Mapping process flows and screens', 9, { out: 'Process & screen map', report: [{ to: 'bima', label: 'Process map' }] }),
    ]);
    yield S('requirements', 'Prioritisation', [
      T('bima', 'Prioritising (MoSCoW) and slicing iterations', 6, { out: 'Prioritised backlog' }),
      T('pandu', 'Recording the requirements baseline', 5),
    ]);
    this.publish('requirements', 'Pandu', `Requirements baseline: ${R.stories.length} stories, ${R.tests.length} acceptance tests`);
    this.publish('iterationplan', 'Pandu', `Iteration plan: ${R.iterations.length} iteration(s)`);
    const g1 = this.openGate('G1', 'Requirements Review', ['Every story has Given/When/Then criteria', 'Each criterion maps to exactly one test case', 'Scope frozen; changes go through the change log', 'Iteration slicing agreed']);
    yield M('requirements', 'Gate G1 — Requirements Review', ['aria', 'bima', 'arka', 'qori', 'pandu'], 'Reviewing the requirements baseline (G1)', 8, { gate: g1 });
    this.closeGate(g1, 'passed', 'Baseline approved, scope frozen');

    /* P3 Design */
    yield S('design', 'Architecture', [
      T('arka', 'Defining solution architecture and integration points', 8, { send: [{ to: 'rangga', label: 'Component design' }, { to: 'mawar', label: 'Data model' }, { to: 'sekar', label: 'Threat model' }] }),
      T('rangga', 'Designing components and API contracts', 9, { out: 'API contract (OpenAPI)' }),
      T('mawar', 'Modelling data and the migration plan', 9, { out: 'Data model & migrations' }),
      T('sekar', 'Threat modelling (STRIDE) and compliance mapping', 9, { out: 'Threat model' }),
    ]);
    yield S('design', 'Decisions', [
      T('arka', 'Recording ADRs and NFRs', 5, { out: 'ADR set' }),
      T('pandu', 'Publishing architecture to the playbook', 5),
    ]);
    this.publish('architecture', 'Pandu', `Architecture: ${R.components.length} components, ${R.adrs.length} ADRs`);
    const g2 = this.openGate('G2', 'Design Review', ['Architecture satisfies the NFRs', 'Threat model has mitigations for each STRIDE class', 'Data migration is backward compatible', 'Test strategy fits the design']);
    yield M('design', 'Gate G2 — Design Review', ['aria', 'arka', 'eka', 'sekar', 'dewa', 'qori', 'pandu'], 'Reviewing the solution design (G2)', 8, { gate: g2 });
    this.closeGate(g2, 'passed', 'Design approved for implementation');

    /* Iteration loop — the playbook iterates the SDLC until every story is done */
    for (const it of R.iterations) {
      this.iteration = it.n;
      it.status = 'active';
      const tcs = R.tests.filter((t) => t.iter === it.n);
      this.emit('iteration', it);
      this.log('aria', `Starting iteration ${it.n}/${R.iterations.length}: ${it.storyIds.join(', ')}`, 'system');

      // TEST DESIGN — RED first
      this.setStep(it, 'test', 'active');
      yield S('test', `Iteration ${it.n}: test strategy`, [T('qori', 'Defining the test strategy — tests before code', 4, { send: [{ to: 'tari', label: 'Write scenarios' }, { to: 'fajar', label: 'Automate scenarios' }] })]);
      yield S('test', `Iteration ${it.n}: author tests`, [
        T('tari', 'Writing Gherkin scenarios', 7, { out: `Scenarios · iteration ${it.n}` }),
        T('fajar', 'Authoring Playwright specs', 8, { out: `Playwright spec · iteration ${it.n}` }),
      ]);
      this.authoredIter = it.n;
      this.emit('scenario');
      yield S('test', `Iteration ${it.n}: confirm RED`, [
        T('fajar', `Running ${tcs.length} new tests — expecting RED`, 5),
        T('qori', 'Verifying the RED baseline', 5),
      ]);
      this.setTests(tcs, 'red');
      this.testReport(tcs, `iteration ${it.n} baseline`);
      this.setStep(it, 'test', 'done', `${tcs.length} scenarios authored; suite confirmed RED`);

      // BUILD — make it GREEN
      this.setStep(it, 'build', 'active');
      yield S('build', `Iteration ${it.n}: work slicing`, [T('eka', 'Slicing stories into tasks and assigning', 4, { send: [{ to: 'joko', label: 'Domain services' }, { to: 'lestari', label: 'UI modules' }, { to: 'wahyu', label: 'Integrations' }] })]);
      yield S('build', `Iteration ${it.n}: implementation`, [
        T('joko', 'Implementing domain services (RED → GREEN)', 9, { out: 'Domain services' }),
        T('lestari', 'Implementing UI and data-testid contract', 9, { out: 'UI modules' }),
        T('wahyu', 'Implementing integration adapters', 8, { out: 'Integration adapters' }),
        T('mawar', 'Applying expand/contract migrations', 6),
      ]);
      yield S('build', `Iteration ${it.n}: refactor`, [
        T('eka', 'Code review and refactor guidance', 5),
        T('joko', 'Refactoring while tests stay green', 5),
      ]);
      this.setStep(it, 'build', 'done', 'implemented against the failing tests, reviewed and refactored');

      // VERIFY
      this.setStep(it, 'verify', 'active');
      yield S('verify', `Iteration ${it.n}: E2E run`, [
        T('fajar', 'Running the Playwright E2E suite', 6),
        T('tari', 'Exploratory testing', 6),
      ]);
      let verifyNote;
      if (R.inject && it.n === 1) {
        const bad = pick(tcs);
        const def = { id: 'DEF-001', iter: it.n, kind: 'Defect', desc: `${bad.id} fails: ${pick(['boundary condition not handled', 'validation message missing', 'status transition not persisted', 'role check too permissive'])}`, status: 'open', test: bad.id };
        R.defects.push(def);
        tcs.forEach((t) => (t.status = t === bad ? 'failed' : 'green'));
        this.refresh();
        this.emit('tests', R.tests);
        this.testReport(tcs, `iteration ${it.n} verification`);
        yield S('verify', `Iteration ${it.n}: defect triage`, [T('qori', `Triaging ${def.id} (${bad.id})`, 4, { report: [{ to: 'eka', label: `${def.id}: ${bad.id}` }] })]);
        yield S('verify', `Iteration ${it.n}: defect fix`, [
          T('joko', `Fixing ${def.id} (test first, then code)`, 6),
          T('lestari', `Pairing on ${def.id}`, 6),
        ]);
        yield S('verify', `Iteration ${it.n}: re-run`, [T('fajar', `Re-running ${bad.id}`, 4)]);
        def.status = 'fixed';
        this.setTests(tcs, 'green');
        this.testReport(tcs, `iteration ${it.n} re-run`);
        verifyNote = `${tcs.length} tests green after 1 rework cycle (${def.id} fixed)`;
      } else {
        this.setTests(tcs, 'green');
        this.testReport(tcs, `iteration ${it.n} verification`);
        verifyNote = `${tcs.length}/${tcs.length} tests green`;
      }
      this.setStep(it, 'verify', 'done', verifyNote);

      // SECURITY
      this.setStep(it, 'security', 'active');
      yield S('security', `Iteration ${it.n}: security review`, [
        T('rama', 'SAST / DAST and dependency scan', 7, { out: `Scan report · iteration ${it.n}` }),
        T('sekar', 'Data-protection and compliance review', 7),
      ]);
      let secNote = 'no open findings';
      if (R.inject && (it.n === 2 || (it.n === 1 && R.iterations.length === 1))) {
        const f = { id: 'SEC-001', iter: it.n, kind: 'Finding (Medium)', desc: 'Missing server-side input length validation', status: 'open' };
        R.defects.push(f);
        this.refresh();
        yield S('security', `Iteration ${it.n}: remediation`, [
          T('rama', `Raising ${f.id}`, 3, { report: [{ to: 'eka', label: `${f.id} Medium` }] }),
          T('wahyu', `Fixing ${f.id} with a new failing test first`, 5),
        ]);
        yield S('security', `Iteration ${it.n}: re-scan`, [T('rama', 'Re-scanning after the fix', 4)]);
        f.status = 'fixed';
        secNote = `${f.id} fixed and re-scanned`;
      }
      this.setStep(it, 'security', 'done', secNote);

      // GATE
      this.setStep(it, 'gate', 'active');
      const g = this.openGate(`G3.${it.n}`, `Iteration ${it.n} Exit`, ['All iteration tests green', 'No open Sev-1/2 defects', 'Security scan clean', 'Playbook updated']);
      yield M('security', `Gate G3.${it.n} — Iteration exit`, ['aria', 'qori', 'eka', 'sekar', 'pandu', 'fajar'], `Reviewing iteration ${it.n} exit criteria`, 8, { gate: g });
      this.closeGate(g, 'passed', R.defects.some((d) => d.iter === it.n) ? 'Passed after rework' : 'Passed first time');
      it.status = 'done';
      this.setStep(it, 'gate', 'done', `${g.id} passed`);
      this.publish('iter' + it.n, 'Pandu', `Iteration ${it.n} closed`);
      const last = it.n === R.iterations.length;
      yield S('security', `Iteration ${it.n}: playbook decision`, [
        T('pandu', last ? 'Updating the playbook for release' : 'Re-planning the next iteration', 4),
        T('aria', last ? 'Approving the release candidate' : `Approving the start of iteration ${it.n + 1}`, 4),
      ]);
    }

    /* P6 Release */
    this.iteration = R.iterations.length;
    yield S('release', 'Release planning', [
      T('dewa', 'Drafting the release plan and change request', 6, { out: 'Release plan', send: [{ to: 'putra', label: 'Prepare pipeline' }, { to: 'nina', label: 'Prepare observability' }] }),
      T('putra', 'Preparing CI/CD pipeline and IaC dry-run', 7, { out: 'Pipeline' }),
      T('nina', 'Setting up dashboards, alerts and SLOs', 7, { out: 'Observability pack' }),
    ]);
    Object.assign(R.release, { plan: true, pipeline: true });
    this.publish('release', 'Pandu', 'Release plan published');
    yield S('release', 'Staging', [
      T('putra', 'Deploying to staging', 5),
      T('fajar', `Running the Playwright regression (${R.tests.length} tests) on staging`, 6),
    ]);
    R.release.staging = true;
    R.release.smoke = true;
    this.log('fajar', `Playwright staging regression: ${R.tests.length} passed, 0 failed`, 'test');
    this.refresh();
    const g4 = this.openGate('G4', 'Go / No-Go', ['Regression green on staging', 'Rollback plan rehearsed', 'Security and compliance sign-off', 'Support runbook ready']);
    yield M('release', 'Gate G4 — Go / No-Go', ['aria', 'dewa', 'qori', 'sekar', 'eka', 'pandu'], 'Go / no-go decision (G4)', 8, { gate: g4 });
    R.release.gonogo = true;
    this.closeGate(g4, 'passed', 'GO — canary rollout approved');
    yield S('release', 'Production rollout', [
      T('putra', 'Deploying to production (canary 10 % → 100 %)', 7),
      T('nina', 'Watching error rate and latency during rollout', 7),
    ]);
    R.release.prod = true;
    this.activeGate = null;
    this.refresh();

    /* P7 Operate */
    this.unlocked.add('operate');
    yield S('operate', 'Operate', [
      T('nina', 'Monitoring SLOs and alerts', 5),
      T('bima', 'Collecting stakeholder feedback', 5),
    ]);
    yield M('operate', 'Retrospective', ['aria', 'pandu', 'bima', 'eka', 'qori', 'dewa', 'sekar', 'arka'], 'Retrospective: what to improve', 7);
    yield S('operate', 'Close-out', [
      T('pandu', 'Finalising and archiving the playbook', 4, { out: 'Playbook v1.0' }),
      T('aria', 'Closing the request', 3),
    ]);
  }
}
