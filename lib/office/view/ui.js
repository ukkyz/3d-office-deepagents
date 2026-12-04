import { PHASES } from '../sim/engine.js';
import { LiveDriver } from '../sim/live-driver.js';
import { AGENTS, AGENT_BY_ID, ZONES, directReports } from '../sim/org.js';
import { makeZip } from '../sim/playbook.js';
import { renderMd } from './md.js';
import { AIPanel } from './ai.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const hex = (n) => '#' + n.toString(16).padStart(6, '0');
const escHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const EXAMPLES = [
  { label: 'e-Faktur & PPN module', type: 'new', title: 'e-Faktur PPN tax invoice module', details: 'Issue and validate tax invoices from posted sales invoices with an approval workflow and an audit trail. Finance needs a monthly report.' },
  { label: 'Multi-warehouse transfer', type: 'enhancement', title: 'Multi-warehouse stock transfer approval', details: 'Enhance inventory so warehouse staff can transfer stock between gudang with manager approval and a stock ledger report.' },
  { label: 'Payroll BPJS / PPh 21', type: 'enhancement', title: 'Payroll BPJS and PPh 21 calculation upgrade', details: 'Update payroll to support configurable BPJS and PPh 21 rates, payslip export and an integration to the accounting ledger.' },
];

export class UI {
  constructor(engine, view, app) {
    this.engine = engine;
    this.view = view;
    this.app = app;
    this.type = 'new';
    this.scKind = 'spec';
    this.logFilter = 'all';
    this.selected = null;
    this.mode = 'sim';
    this.ai = new AIPanel(this);
    this.liveDriver = new LiveDriver(engine, {
      onGateChange: (gate) => this.renderLiveGate(gate),
      onError: (msg) => this.toast(msg),
      onStateChange: () => this.status(),
    });
    this.buildPipeline();
    this.buildExamples();
    this.buildCamDock();
    this.buildOrg();
    this.bind();
    this.subscribe();
    this.renderTests();
    this.status();
    this.renderMode();
    this.ai.load();
  }

  toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(this._tt);
    this._tt = setTimeout(() => (t.style.display = 'none'), 2600);
  }

  buildPipeline() {
    const p = $('#pipeline');
    const chip = (ph) => `<span class="chip" data-phase="${ph.id}" data-testid="phase-${ph.id}">${ph.name}</span>`;
    const pre = PHASES.filter((x) => !x.loop && ['intake', 'requirements', 'design'].includes(x.id)).map(chip).join('');
    const loop = PHASES.filter((x) => x.loop).map(chip).join('');
    const post = PHASES.filter((x) => ['release', 'operate'].includes(x.id)).map(chip).join('');
    p.innerHTML = `${pre}<span class="loop"><span class="lbl" data-testid="iter-label">↻ iter –</span>${loop}</span>${post}`;
  }

  buildExamples() {
    const box = $('#examples');
    EXAMPLES.forEach((ex, i) => {
      const b = document.createElement('button');
      b.textContent = ex.label;
      b.dataset.testid = `example-${i}`;
      b.onclick = () => {
        this.setType(ex.type);
        $('#req-title').value = ex.title;
        $('#req-details').value = ex.details;
      };
      box.appendChild(b);
    });
  }

  buildCamDock() {
    const dock = $('#camdock');
    const names = [['overview', 'Overview'], ['top', 'Top'], ['exec', 'Executive'], ['war', 'War Room'], ['product', 'Product'], ['arch', 'Architecture'], ['eng', 'Engineering'], ['qa', 'QA Lab'], ['sec', 'Security'], ['ops', 'DevOps'], ['lobby', 'Service Desk']];
    dock.innerHTML =
      names.map(([k, n]) => `<button data-cam="${k}" data-testid="cam-${k}">${n}</button>`).join('') +
      `<span style="width:1px;background:var(--line)"></span>` +
      `<button id="tg-lines" class="on" data-testid="toggle-lines">Reporting lines</button><button id="tg-tags" data-testid="toggle-tags">Roles</button><button id="tg-auto" data-testid="toggle-auto">Auto-director</button>`;
    $$('[data-cam]', dock).forEach((b) => (b.onclick = () => { this.view?.flyTo(b.dataset.cam); this.view && this.view.setAuto(false); $('#tg-auto').classList.remove('on'); }));
    const tg = (id, fn) => { const b = $(id); b.onclick = () => { b.classList.toggle('on'); fn(b.classList.contains('on')); }; };
    tg('#tg-lines', (v) => this.view?.setLines(v));
    tg('#tg-tags', (v) => this.view?.setTags(!v));
    tg('#tg-auto', (v) => this.view?.setAuto(v));
  }

  buildOrg() {
    const el = $('#org-tree');
    const render = (id, depth) => {
      const a = AGENT_BY_ID[id];
      const st = this.engine.agentMap[id];
      return `<div class="n ind${depth}" data-agent="${id}" data-testid="org-${id}"><span class="d" style="background:${hex(ZONES[a.zone].color)}"></span><b>${a.name}</b><span style="color:var(--mute)">${a.role}</span><span class="mb" data-ai-model="${id}" data-testid="model-${id}">${this.ai ? this.ai.badgeText(id) : 'sim'}</span><span class="st2" data-st="${id}">${st.state}</span></div>` +
        directReports(id).map((c) => render(c, Math.min(depth + 1, 2))).join('');
    };
    el.innerHTML = render('aria', 0);
    el.onclick = (e) => { const n = e.target.closest('[data-agent]'); if (n) this.select(n.dataset.agent); };
    this._orgTimer = setInterval(() => {
      $$('[data-st]', el).forEach((s) => (s.textContent = this.engine.agentMap[s.dataset.st].state));
      if (this.selected) this.renderCard();
    }, 400);
  }

  dispose() {
    if (this._orgTimer) clearInterval(this._orgTimer);
    clearTimeout(this._tt);
    this.liveDriver?.dispose();
  }

  isLiveActive() {
    return this.mode === 'live' && Boolean(this.ai?.liveRuns);
  }

  setType(t) {
    this.type = t;
    $$('#type-seg button').forEach((b) => b.classList.toggle('on', b.dataset.type === t));
  }

  select(id) {
    this.selected = id;
    this.renderCard();
  }

  renderCard() {
    const c = $('#agentcard');
    const a = AGENT_BY_ID[this.selected];
    if (!a) { c.style.display = 'none'; return; }
    const s = this.engine.agentMap[this.selected];
    const boss = a.boss ? AGENT_BY_ID[a.boss].name : '— (top of hierarchy)';
    const reps = directReports(a.id).map((i) => AGENT_BY_ID[i].name).join(', ') || '—';
    c.style.display = 'block';
    const html = `<div style="display:flex;justify-content:space-between"><h4 data-testid="card-name">${a.name}</h4><button id="card-x" style="padding:0 8px">✕</button></div>
      <div class="meta">${a.role} · Tier ${a.tier} · ${ZONES[a.zone].name}</div><div style="margin-bottom:8px">${a.duty}</div>
      <div class="kv"><span>State</span><b data-testid="card-state">${s.state}</b></div>
      <div class="kv"><span>Task</span><b style="text-align:right;max-width:190px">${s.bubble || '—'}</b></div>
      <div class="kv"><span>Reports to</span><b>${boss}</b></div>
      <div class="kv"><span>AI model</span><b style="text-align:right;max-width:190px" data-testid="card-model">${this.ai ? this.ai.modelText(a.id) : 'simulated'}</b></div>
      <div class="kv"><span>Direct reports</span><b style="text-align:right;max-width:190px">${reps}</b></div>
      <div class="kv"><span>Artifacts produced</span><b>${s.produced}</b></div>`;
    // The status interval refreshes this card; avoid replacing an unchanged
    // close button while the user is trying to click it.
    if (html !== this.cardHtml) {
      c.innerHTML = html;
      this.cardHtml = html;
      $('#card-x').onclick = () => { this.selected = null; c.style.display = 'none'; };
    }
  }

  bind() {
    $$('#type-seg button').forEach((b) => (b.onclick = () => this.setType(b.dataset.type)));
    $('#submit-request').onclick = async () => {
      const title = $('#req-title').value.trim();
      if (!title) { this.toast('Give the request a title first.'); $('#req-title').focus(); return; }
      this.app.speedApply();
      if (this.isLiveActive()) {
        try {
          await this.liveDriver.startRun({
            type: this.type,
            title,
            details: $('#req-details').value,
            iterations: +$('#req-iterations').value,
          });
          this.toast('Live DeepAgents run started — streaming SSE events.');
        } catch {
          // liveDriver.onError already surfaced toast
        }
        return;
      }
      this.engine.start({ type: this.type, title, details: $('#req-details').value, iterations: +$('#req-iterations').value, seed: $('#req-seed').value, inject: $('#req-inject').checked });
    };
    $('#btn-pause').onclick = () => this.engine.pause(!this.engine.paused);
    $('#btn-ff').onclick = () => {
      if (this.engine.run?.live) {
        this.toast('Skip-to-end applies to simulated runs only; approve gates in Live AI mode.');
        return;
      }
      this.engine.fastForward();
    };
    $('#btn-reset').onclick = () => {
      if (this.liveDriver?.activeRunId) {
        void this.liveDriver.cancelActiveRun('Reset from office UI');
      }
      this.renderLiveGate(null);
      this.engine.reset();
      this.selected = null;
      this.renderCard();
    };
    $$('[data-speed]').forEach((b) => (b.onclick = () => {
      this.app.speed = +b.dataset.speed;
      $$('[data-speed]').forEach((x) => x.classList.toggle('on', x === b));
    }));
    $$('.tabs button').forEach((b) => (b.onclick = () => {
      $$('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
      $$('.pane').forEach((p) => p.classList.toggle('on', p.id === 'pane-' + b.dataset.tab));
    }));
    $$('#sc-seg button').forEach((b) => (b.onclick = () => {
      this.scKind = b.dataset.sc;
      $$('#sc-seg button').forEach((x) => x.classList.toggle('on', x === b));
      this.renderScenario();
    }));
    $$('#log-filters button').forEach((b) => (b.onclick = () => {
      this.logFilter = b.dataset.f;
      $$('#log-filters button').forEach((x) => x.classList.toggle('on', x === b));
      this.renderLog();
    }));
    $$('[data-mode]').forEach((b) => (b.onclick = () => this.setMode(b.dataset.mode)));
    $('#copy-playbook').onclick = () => this.copy(this.engine.markdown, 'Playbook markdown');
    $('#copy-scenario').onclick = () => this.copy($('#scenario-code').textContent, 'Scenario');
    $('#dl-zip').onclick = () => this.downloadZip();
    this.view && (this.view.onSelect = (id) => this.select(id));
  }

  async copy(text, what) {
    try { await navigator.clipboard.writeText(text); this.toast(`${what} copied to clipboard`); }
    catch { this.toast('Clipboard blocked here — select the text and copy manually'); }
  }

  bundleFiles() {
    const r = this.engine.run;
    const sc = this.engine.scenario();
    const dir = r.slug;
    return [
      { name: `${dir}/playbook.md`, data: this.engine.markdown },
      { name: `${dir}/scenario.feature`, data: sc.feature },
      { name: `${dir}/${dir}.spec.js`, data: sc.spec },
      { name: `${dir}/playwright.config.js`, data: sc.config },
      { name: `${dir}/run-trace.json`, data: JSON.stringify({ run: { id: r.id, title: r.title, type: r.type, seed: r.seed }, gates: this.engine.gates, tests: r.tests, defects: r.defects, artifacts: r.artifacts, log: this.engine.logs }, null, 2) },
    ];
  }

  downloadZip() {
    if (!this.engine.run) return;
    const bytes = makeZip(this.bundleFiles());
    this.lastZip = bytes;
    try {
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `${this.engine.run.slug}-delivery-bundle.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      this.toast('Bundle download started — if your viewer blocks downloads, use the Copy buttons');
    } catch { this.toast('Downloads are blocked here — use the Copy buttons'); }
  }

  subscribe() {
    const e = this.engine;
    e.on('status', () => this.status());
    e.on('pause', () => this.status());
    e.on('reset', () => { $('#pb').innerHTML = '<p style="color:var(--mute)">The Playbook Keeper will open the playbook as soon as a request is submitted.</p>'; this.renderLog(); this.renderTests(); this.renderScenario(); this.pipeline(); $('[data-testid=playbook-version]').textContent = 'v0.0'; $('#pb-sub').textContent = 'waiting for a request'; });
    e.on('phase', () => this.pipeline());
    e.on('iteration', () => this.pipeline());
    e.on('run', () => this.renderTests());
    e.on('tests', () => this.renderTests());
    e.on('scenario', () => this.renderScenario());
    e.on('playbook', ({ version, markdown }) => {
      const pane = $('#pane-playbook');
      const top = pane.scrollTop;
      $('#pb').innerHTML = renderMd(markdown);
      pane.scrollTop = top;
      $('[data-testid=playbook-version]').textContent = version;
      document.body.dataset.pbVersion = version;
      $('#pb-sub').textContent = `${e.run.id} · ${e.status}`;
    });
    e.on('log', (l) => {
      if (this.logFilter === 'all' || this.logFilter === l.kind) {
        const box = $('#log');
        const stick = box.parentElement.scrollTop + box.parentElement.clientHeight >= box.parentElement.scrollHeight - 30;
        box.insertAdjacentHTML('beforeend', this.logHtml(l));
        if (stick) box.parentElement.scrollTop = box.parentElement.scrollHeight;
      }
    });
  }

  logHtml(l) {
    const msg = l.msg.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return `<div class="logline ${l.kind}" data-testid="log-entry" data-kind="${l.kind}"><time>${mmss(l.t)}</time><b>${l.who}</b><span>${msg}</span></div>`;
  }
  renderLog() {
    $('#log').innerHTML = this.engine.logs.filter((l) => this.logFilter === 'all' || l.kind === this.logFilter).map((l) => this.logHtml(l)).join('');
  }

  renderTests() {
    const tests = this.engine.run ? this.engine.run.tests : [];
    for (const s of ['planned', 'red', 'failed', 'green']) $(`[data-testid=count-${s}]`).textContent = tests.filter((t) => t.status === s).length;
    $('#test-rows').innerHTML = tests.map((t) => `<tr data-testid="test-row-${t.id}"><td><b>${t.id}</b> ${t.title.replace(/</g, '&lt;')}</td><td>${t.ac}</td><td>${t.story}</td><td>${t.iter}</td><td><span class="st" data-status="${t.status}">${t.status.toUpperCase()}</span></td></tr>`).join('') || '<tr><td colspan="5" style="color:var(--mute)">No tests yet — they are derived from acceptance criteria.</td></tr>';
  }

  renderScenario() {
    const sc = this.engine.scenario();
    const txt = sc[this.scKind] || '';
    $('#scenario-code').textContent = txt || '// The scenario is authored in the Test (RED) phase.';
  }

  pipeline() {
    const e = this.engine;
    const order = PHASES.map((p) => p.id);
    const cur = order.indexOf(e.phase);
    const finished = e.phase === 'done';
    $$('#pipeline .chip').forEach((c) => {
      const i = order.indexOf(c.dataset.phase);
      c.classList.toggle('active', c.dataset.phase === e.phase);
      c.classList.toggle('done', finished || (cur > -1 && i < cur && c.dataset.phase !== e.phase));
    });
    $('[data-testid=iter-label]').textContent = e.run ? `↻ iter ${e.iteration || 0}/${e.run.iterations.length}` : '↻ iter –';
    document.body.dataset.phase = e.phase || 'none';
    document.body.dataset.iteration = String(e.iteration || 0);
  }

  status() {
    const e = this.engine;
    document.body.dataset.status = e.status;
    const running = e.status === 'running';
    const isLiveRun = Boolean(e.run?.live);
    $('#submit-request').disabled = running;
    $('#btn-pause').disabled = !running || isLiveRun;
    $('#btn-pause').textContent = e.paused ? 'Resume' : 'Pause';
    $('#btn-ff').disabled = !running || isLiveRun;
    $('#dl-zip').disabled = e.status === 'idle' || !e.run;
    for (const id of ['#req-title', '#req-details', '#req-iterations', '#req-seed', '#req-inject']) $(id).disabled = running;
    $$('#type-seg button').forEach((b) => (b.disabled = running));
  }

  renderLiveGate(gate) {
    const box = $('#live-gate-bar');
    if (!box) return;
    if (!gate) {
      box.style.display = 'none';
      box.innerHTML = '';
      return;
    }
    const blockers = (gate.blockers || []).length
      ? `<div style="color:var(--red);margin-top:4px">${gate.blockers.map(escHtml).join('<br>')}</div>`
      : '';
    const warnings = (gate.warnings || []).length
      ? `<div style="color:var(--amber);margin-top:4px">${gate.warnings.map(escHtml).join('<br>')}</div>`
      : '';
    box.style.display = 'block';
    box.innerHTML = `
      <h4>Gate ${escHtml(gate.gateId)} · ${escHtml(gate.gateName)} (attempt ${Number(gate.attempt || 1)})</h4>
      <div style="color:var(--mute)">${escHtml(gate.summary || 'Awaiting operator sign-off in War Room.')}</div>
      ${blockers}${warnings}
      <input id="live-gate-note" data-testid="live-gate-note" type="text" placeholder="Reviewer note (optional)" style="margin-top:6px;padding:4px 6px;font-size:11px">
      <div class="lg-actions">
        <button id="live-gate-approve" class="primary" data-testid="live-gate-approve" ${gate.blockers?.length ? 'disabled title="Blocked by open High/Critical security findings"' : ''}>Approve</button>
        <button id="live-gate-reject" data-testid="live-gate-reject">Reject &amp; rework</button>
      </div>`;
    const approveBtn = $('#live-gate-approve', box);
    const rejectBtn = $('#live-gate-reject', box);
    const submit = async (decision) => {
      const note = $('#live-gate-note', box)?.value || '';
      if (approveBtn) approveBtn.disabled = true;
      if (rejectBtn) rejectBtn.disabled = true;
      try {
        await this.liveDriver.submitGateDecision(decision, note);
        this.toast(`Gate ${gate.gateId} ${decision === 'approve' ? 'approved' : 'rejected'}.`);
      } catch {
        if (approveBtn && !gate.blockers?.length) approveBtn.disabled = false;
        if (rejectBtn) rejectBtn.disabled = false;
      }
    };
    if (approveBtn) approveBtn.onclick = () => submit('approve');
    if (rejectBtn) rejectBtn.onclick = () => submit('reject');
  }

  setMode(mode) {
    if (mode === 'live' && !(this.ai && this.ai.state === 'ready' && this.ai.configured)) return;
    this.mode = mode;
    $$('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    if (mode === 'live') {
      this.toast(
        this.ai?.liveRuns
          ? 'Live AI mode enabled — requests run real DeepAgents models and stream over SSE.'
          : 'Live AI is configured — runs still use the simulated engine until the agent graph ships (Phase 2).',
      );
    }
    this.renderMode();
  }

  renderMode() {
    const live = $('[data-mode=live]');
    const note = $('#mode-note');
    if (!live || !note) return;
    const ready = this.ai?.state === 'ready';
    const loading = this.ai?.state === 'loading';
    const configured = Boolean(this.ai?.configured);
    live.disabled = !ready || !configured;
    live.title = live.disabled
      ? 'Configure at least one agent credential in the AI Providers tab first'
      : 'Switch between scripted simulation and real DeepAgents SSE streaming';
    if (!configured) this.mode = 'sim';
    $$('[data-mode]').forEach((b) => b.classList.toggle('on', b.dataset.mode === this.mode));
    note.textContent = loading
      ? 'Checking for an AI provider server…'
      : !ready
        ? 'API offline: the Next.js /api routes are not reachable, so the office stays simulated.'
        : !configured
          ? 'Live AI is off: no agent has a working key yet — bind one in the AI Providers tab.'
          : !this.ai?.liveRuns
            ? 'Live AI is configured; runs still use the simulated engine until the agent graph ships (Phase 2).'
            : this.mode === 'live'
              ? 'Live AI active: submits a real DeepAgents run and streams subagent activity & gates over SSE.'
              : 'Live AI ready (opt-in): click Live AI to stream real DeepAgents runs, or stay in Simulated mode.';
    note.dataset.state = configured ? 'ready' : 'off';
  }

  tickStatus() {
    const e = this.engine;
    $('#statusbar').textContent = `sim ${mmss(e.clock)} · ${e.status}${e.paused ? ' (paused)' : ''} · phase ${e.phase || '—'} · ${this.app.speed}×`;
  }
}
