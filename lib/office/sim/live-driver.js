// Phase 9: LiveDriver — maps normalized, redacted SSE run events onto the 3D
// office Engine without exposing raw prompts, credentials, or sensitive payloads.
//
// Recovery boundary note:
//   LiveDriver uses EventSource (`Last-Event-ID` / `?afterSeq=`) plus snapshot
//   resynchronization (`GET /api/runs/:id`) on `stream.gap` to keep the 3D office
//   in sync across transient disconnects. This is UI stream continuity, not
//   durable in-flight inner-agent checkpointing (Phase 10).

import { AGENT_BY_ID, lobbySlot, warSeat } from './org.js';

const STREAM_EVENT_TYPES = [
  'run.started',
  'run.paused',
  'run.resumed',
  'run.completed',
  'run.failed',
  'run.cancelled',
  'phase.started',
  'phase.completed',
  'agent.delegated',
  'agent.working',
  'agent.tool_called',
  'agent.message',
  'agent.completed',
  'artifact.written',
  'artifact.synthesized',
  'tests.started',
  'tests.completed',
  'tdd.checked',
  'gate.opened',
  'gate.decided',
  'model.fallback',
  'stream.gap',
];

function slugify(title) {
  return (
    String(title || 'live-run')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'live-run'
  );
}

function mapPhaseIdToEnginePhase(phaseId) {
  if (!phaseId) return null;
  if (phaseId === 'intake') return 'intake';
  if (phaseId === 'requirements') return 'requirements';
  if (phaseId === 'design') return 'design';
  if (phaseId.startsWith('iteration')) return 'build';
  if (phaseId === 'release') return 'release';
  return phaseId;
}

function parseIterationFromPhase(phaseId) {
  if (!phaseId) return 0;
  const m = /^iteration-(\d+)$/.exec(phaseId);
  return m ? Math.max(1, Number(m[1])) : 0;
}

function knownAgent(id) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(AGENT_BY_ID, id) ? id : null;
}

function gateCommitteeFor(phaseId) {
  const lead =
    phaseId === 'requirements'
      ? 'bima'
      : phaseId === 'design'
        ? 'arka'
        : phaseId && phaseId.startsWith('iteration')
          ? 'eka'
          : phaseId === 'release'
            ? 'dewa'
            : null;
  const members = ['aria', lead, 'pandu', 'qori', 'sekar'].filter(Boolean);
  return [...new Set(members)];
}

export class LiveDriver {
  constructor(engine, opts = {}) {
    this.engine = engine;
    this.fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this.EventSourceImpl =
      opts.EventSourceImpl || (typeof EventSource !== 'undefined' ? EventSource : null);
    this.onGateChange = opts.onGateChange || null;
    this.onError = opts.onError || null;
    this.onStateChange = opts.onStateChange || null;

    this.activeRunId = null;
    this.eventSource = null;
    this.lastSeq = 0;
    this.seenSeqs = new Set();
    this.duplicatesIgnored = 0;
    this.gapsObserved = 0;
    this.pendingGate = null;
    this.disposed = false;
  }

  get isStreaming() {
    return Boolean(this.eventSource);
  }

  resetTracking() {
    this.closeStream();
    this.activeRunId = null;
    this.lastSeq = 0;
    this.seenSeqs.clear();
    this.duplicatesIgnored = 0;
    this.gapsObserved = 0;
    this.pendingGate = null;
    this.onGateChange?.(null);
  }

  closeStream() {
    if (this.eventSource) {
      try {
        this.eventSource.close();
      } catch {
        // ignore
      }
      this.eventSource = null;
      this.onStateChange?.({ streaming: false, runId: this.activeRunId });
    }
  }

  dispose() {
    this.disposed = true;
    this.resetTracking();
  }

  initEngineRun({ runId, title, type, details, iterations }) {
    const e = this.engine;
    e.reset();
    const nIter = Math.max(1, Math.min(Number(iterations) || 1, 10));
    const iterList = Array.from({ length: nIter }, (_, i) => ({
      n: i + 1,
      storyIds: [],
      status: 'planned',
      steps: {},
    }));

    e.run = {
      id: runId,
      slug: slugify(title),
      live: true,
      type: type === 'enhancement' ? 'enhancement' : 'new',
      title,
      details: details || '',
      seed: 'LIVE',
      inject: false,
      date: e.today,
      domain: { name: 'Live Delivery', entities: [] },
      stories: [],
      nfrs: [],
      adrs: [],
      components: [],
      risks: [],
      iterations: iterList,
      tests: [],
      defects: [],
      artifacts: [],
      release: { plan: false, pipeline: false, staging: false, smoke: false, gonogo: false, prod: false },
      liveMarkdown: `# ${title}\n\n_Live DeepAgents run \`${runId}\` started — awaiting phase artifacts…_\n`,
      liveScenario: { feature: '', spec: '', config: '' },
    };
    e.status = 'running';
    e.phase = 'intake';
    e.version = 'v0.1';
    e.emit('status', e.status);
    e.emit('run', e.run);
    e.emit('phase', { phase: e.phase, iteration: e.iteration });
    e.refresh();
  }

  async startRun(req) {
    if (!this.fetchImpl) throw new Error('fetch is not available');
    const title = String(req.title || '').trim();
    if (!title) throw new Error('Request title is required');

    this.resetTracking();
    const requestType =
      req.type === 'enhancement'
        ? 'enhancement'
        : req.type === 'bugfix'
          ? 'bugfix'
          : 'new-app';
    const iterations = Math.max(1, Math.min(Number(req.iterations) || 1, 10));

    const res = await this.fetchImpl('/api/runs', {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        title,
        requestType,
        iterations,
        async: true,
      }),
    });

    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok || !body?.run?.runId) {
      const authHint =
        res.status === 401 || res.status === 403
          ? ' — sign in as an operator at /console first'
          : '';
      const msg = `${body?.error || `Failed to start live run (HTTP ${res.status})`}${authHint}`;
      this.onError?.(msg, res.status);
      throw new Error(msg);
    }

    const runId = body.run.runId;
    this.activeRunId = runId;
    this.initEngineRun({ runId, title, type: req.type, details: req.details, iterations });
    this.connectStream(runId, { afterSeq: 0 });
    return body.run;
  }

  connectStream(runId, opts = {}) {
    this.closeStream();
    this.activeRunId = runId;
    if (!this.EventSourceImpl) return null;

    const afterSeq = typeof opts.afterSeq === 'number' ? opts.afterSeq : this.lastSeq;
    const url = `/api/runs/${encodeURIComponent(runId)}/events?afterSeq=${afterSeq}`;
    const es = new this.EventSourceImpl(url);
    this.eventSource = es;
    this.onStateChange?.({ streaming: true, runId });

    const onFrame = (evt) => {
      if (!evt?.data) return;
      try {
        const envelope = JSON.parse(evt.data);
        this.ingestEvent(envelope);
      } catch {
        // Ignore malformed frame
      }
    };

    for (const evtType of STREAM_EVENT_TYPES) {
      es.addEventListener(evtType, onFrame);
    }
    es.onmessage = onFrame;
    es.onerror = () => {
      // Browser EventSource reconnects automatically with Last-Event-ID while readyState === CONNECTING.
      if (es.readyState === 2 /* CLOSED */) {
        this.onStateChange?.({ streaming: false, runId });
      }
    };
    return es;
  }

  async submitGateDecision(decision, note = '') {
    if (!this.fetchImpl || !this.activeRunId || !this.pendingGate) {
      throw new Error('No pending live gate to review');
    }
    const gateId = this.pendingGate.gateId;
    const res = await this.fetchImpl(`/api/runs/${encodeURIComponent(this.activeRunId)}/gate`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        gateId,
        decision,
        note,
        async: true,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.ok) {
      const msg = body?.error || `Gate decision failed (HTTP ${res.status})`;
      this.onError?.(msg, res.status);
      throw new Error(msg);
    }
    return body;
  }

  async cancelActiveRun(reason = 'Cancelled from office UI') {
    const runId = this.activeRunId;
    this.closeStream();
    if (runId && this.fetchImpl) {
      try {
        await this.fetchImpl(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify({ reason }),
        });
      } catch {
        // Best-effort cancellation
      }
    }
    this.resetTracking();
  }

  async syncArtifacts(runId) {
    if (!this.fetchImpl || !runId || this.activeRunId !== runId) return;
    try {
      const res = await this.fetchImpl(`/api/runs/${encodeURIComponent(runId)}/artifacts`, {
        headers: { accept: 'application/json' },
      });
      if (!res.ok) return;
      const body = await res.json();
      if (!body?.ok || !this.engine.run || this.engine.run.id !== runId) return;
      if (body.playbook?.markdown) {
        this.engine.run.liveMarkdown = body.playbook.markdown;
        const bump = (this.engine.changelog.length || 0) + 1;
        this.engine.changelog.push({ v: bump, t: this.engine.clock, by: 'pandu', what: 'Synced live artifacts' });
        if (this.engine.status !== 'complete') {
          this.engine.version = `v0.${bump}`;
        }
        this.engine.refresh();
      }
      if (body.playbook?.feature || body.playbook?.spec) {
        this.engine.run.liveScenario = {
          feature: body.playbook.feature || '',
          spec: body.playbook.spec || '',
          config: this.engine.run.liveScenario?.config || '',
        };
        this.engine.emit('scenario', this.engine.run.liveScenario);
      }
    } catch {
      // Non-fatal UI sync
    }
  }

  async syncSnapshot(runId) {
    if (!this.fetchImpl || !runId || this.activeRunId !== runId) return;
    try {
      const res = await this.fetchImpl(`/api/runs/${encodeURIComponent(runId)}`, {
        headers: { accept: 'application/json' },
      });
      if (!res.ok) return;
      const body = await res.json();
      const run = body?.run;
      if (!run || !this.engine.run || this.engine.run.id !== runId) return;

      for (const rg of run.gates || []) {
        if (rg.status === 'approved' || rg.status === 'rejected') {
          let eg = this.engine.gates.find((x) => x.id === rg.id);
          if (!eg) {
            eg = this.engine.openGate(rg.id, rg.name || rg.title || rg.id, rg.criteria || []);
          }
          if (eg.result === 'in-review') {
            this.engine.closeGate(eg, rg.status === 'approved' ? 'passed' : 'failed', 'Synced after stream gap');
          }
        }
      }

      if (run.status === 'awaiting_approval' && run.currentGateId) {
        const g = (run.gates || []).find((x) => x.id === run.currentGateId);
        if (g) {
          this.applyGateOpened({
            gateId: g.id,
            gateName: g.name,
            phaseId: g.phaseId,
            attempt: g.attempt,
            criteria: g.criteria || [],
            summary: (run.phases || []).find((p) => p.id === g.phaseId)?.summary || '',
            blockers: body.gateDiagnostics?.blockers || [],
            warnings: body.gateDiagnostics?.warnings || [],
          });
        }
      } else if (run.status === 'completed' && this.engine.status !== 'complete') {
        await this.syncArtifacts(runId);
        this.engine.finish();
        this.closeStream();
      } else if (run.status === 'failed') {
        this.handleTerminalFailure(run.error || 'Live run failed', Boolean(run.cancelledAt));
      }
      void this.syncArtifacts(runId);
    } catch {
      // Ignore transient snapshot error
    }
  }

  /**
   * Processes one normalized `RunStreamEvent`. Safe to call directly in offline tests
   * or from EventSource frames. Deduplicates by `seq` and never invents agent IDs.
   */
  ingestEvent(envelope) {
    if (!envelope || typeof envelope !== 'object' || typeof envelope.type !== 'string') {
      return false;
    }

    const e = this.engine;
    if (!e.run && envelope.runId) {
      this.activeRunId = envelope.runId;
      this.initEngineRun({
        runId: envelope.runId,
        title: String(envelope.payload?.title || 'Live Delivery Run'),
        type: envelope.payload?.requestType === 'enhancement' ? 'enhancement' : 'new',
        details: '',
        iterations: Number(envelope.payload?.iterations) || 1,
      });
    }

    if (envelope.type === 'stream.gap') {
      this.gapsObserved += 1;
      const missed = Number(envelope.payload?.missedCount ?? envelope.payload?.droppedCount ?? 0);
      e.log('system', `Stream gap detected (${missed} event(s) skipped) — resynchronizing run state`, 'system');
      if (this.activeRunId) {
        void this.syncSnapshot(this.activeRunId);
      }
      return true;
    }

    if (typeof envelope.seq === 'number' && envelope.seq > 0) {
      if (this.seenSeqs.has(envelope.seq)) {
        this.duplicatesIgnored += 1;
        return false;
      }
      this.seenSeqs.add(envelope.seq);
      if (envelope.seq > this.lastSeq) this.lastSeq = envelope.seq;
    }

    const agentId = knownAgent(envelope.agentId);
    const parentAgentId = knownAgent(envelope.parentAgentId);
    const payload = envelope.payload || {};

    switch (envelope.type) {
      case 'run.started': {
        const aria = e.agentMap.aria;
        if (aria) {
          e.sendTo(aria, lobbySlot());
          aria.state = 'working';
          aria.bubble = 'Receiving live request';
        }
        e.log('system', `Live run ${envelope.runId} started: "${payload.title || e.run?.title || ''}"`, 'system');
        break;
      }

      case 'phase.started': {
        const mapped = mapPhaseIdToEnginePhase(envelope.phaseId);
        const iter = parseIterationFromPhase(envelope.phaseId);
        if (iter > 0) {
          e.iteration = iter;
          e.emit('iteration', e.run?.iterations?.[iter - 1] || { n: iter });
        }
        if (mapped && mapped !== e.phase) {
          e.phase = mapped;
          e.emit('phase', { phase: e.phase, iteration: e.iteration });
        }
        // Return non-meeting agents home at the start of a new phase
        for (const ag of e.agents) {
          if (ag.state === 'meeting') ag.state = 'idle';
          ag.bubble = '';
          e.sendTo(ag, ag.def.home);
        }
        const owner = knownAgent(payload.owner) || agentId;
        if (owner && e.agentMap[owner]) {
          e.agentMap[owner].state = 'working';
          e.agentMap[owner].bubble = String(payload.label || envelope.phaseId || 'Working').slice(0, 48);
        }
        e.log(owner || 'system', `Phase started: ${payload.label || envelope.phaseId}`, 'task');
        break;
      }

      case 'agent.delegated': {
        const fromId = knownAgent(payload.fromAgentId) || agentId;
        const toId = knownAgent(payload.toAgentId);
        const summary = String(payload.taskSummary || 'Delegated task').slice(0, 60);
        if (fromId && e.agentMap[fromId]) {
          const fromAg = e.agentMap[fromId];
          if (fromAg.state !== 'meeting') {
            e.sendTo(fromAg, fromAg.def.home);
            fromAg.state = 'working';
            fromAg.bubble = `→ ${toId ? AGENT_BY_ID[toId].name : 'subtask'}`;
          }
        }
        if (toId && e.agentMap[toId]) {
          const toAg = e.agentMap[toId];
          e.sendTo(toAg, toAg.def.home);
          toAg.state = 'working';
          toAg.bubble = summary;
          // Switch sub-phase inside an iteration based on specialist zone
          if (e.phase && ['test', 'build', 'verify', 'security'].includes(e.phase)) {
            const z = toAg.def.zone;
            const nextSub = z === 'qa' ? 'test' : z === 'sec' ? 'security' : 'build';
            if (nextSub !== e.phase) {
              e.phase = nextSub;
              e.emit('phase', { phase: e.phase, iteration: e.iteration });
            }
          }
        }
        if (fromId && toId) {
          e.packet(fromId, toId, summary, 'down');
        } else {
          e.log(fromId || 'system', `Delegation: ${summary}`, 'msg');
        }
        break;
      }

      case 'agent.working':
      case 'agent.tool_called':
      case 'agent.message': {
        const label =
          envelope.type === 'agent.tool_called'
            ? `Tool: ${payload.toolName || 'tool'}${payload.filePath ? ` (${payload.filePath})` : ''}`
            : envelope.type === 'agent.message'
              ? String(payload.preview || 'Reporting').slice(0, 56)
              : `Active (${payload.node || payload.customKind || 'thinking'})`;

        if (agentId && e.agentMap[agentId]) {
          const ag = e.agentMap[agentId];
          if (ag.state !== 'meeting') {
            e.sendTo(ag, ag.def.home);
            ag.state = 'working';
            ag.bubble = label;
          }
          if (envelope.type === 'agent.tool_called' && payload.toolName === 'run_tests' && e.iteration > 0) {
            e.phase = 'verify';
            e.emit('phase', { phase: 'verify', iteration: e.iteration });
          }
          if (envelope.type !== 'agent.working') {
            e.log(agentId, label, 'task');
          }
        } else {
          // Unknown subgraph namespace: never invent an office agent!
          if (envelope.type !== 'agent.working') {
            e.log('system', label, 'info');
          }
        }
        break;
      }

      case 'agent.completed': {
        const summary = String(payload.summary || 'Completed').slice(0, 60);
        if (agentId && e.agentMap[agentId]) {
          const ag = e.agentMap[agentId];
          const reportTo = parentAgentId || knownAgent(ag.def.boss);
          if (reportTo && e.agentMap[reportTo]) {
            e.packet(agentId, reportTo, summary, 'up');
          } else {
            e.log(agentId, summary, 'task');
          }
          if (ag.state !== 'meeting') {
            ag.state = 'idle';
            ag.bubble = '';
          }
        } else {
          e.log('system', `Subgraph completed: ${summary}`, 'info');
        }
        break;
      }

      case 'artifact.written':
      case 'artifact.synthesized': {
        const relPath = String(payload.path || 'artifacts/output.json');
        const owner = agentId || 'pandu';
        if (e.agentMap[owner]) {
          e.agentMap[owner].produced += 1;
        }
        if (e.run) {
          const exists = e.run.artifacts.some((a) => a.name === relPath);
          if (!exists) {
            const art = {
              id: `A-${String(++e.artSeq).padStart(2, '0')}`,
              name: relPath,
              owner,
              phase: e.phase || envelope.phaseId || 'live',
            };
            e.run.artifacts.push(art);
            e.emit('artifact', art);
          }
        }
        const tag = envelope.type === 'artifact.synthesized' ? 'Synthesized baseline' : 'Artifact written';
        e.log(owner, `${tag}: ${relPath}`, 'playbook');
        if (this.activeRunId) {
          void this.syncArtifacts(this.activeRunId);
        }
        break;
      }

      case 'tests.started': {
        if (e.iteration > 0) {
          e.phase = payload.testPhase === 'RED' ? 'test' : 'verify';
          e.emit('phase', { phase: e.phase, iteration: e.iteration });
        }
        const who = agentId || 'qori';
        if (e.agentMap[who] && e.agentMap[who].state !== 'meeting') {
          e.agentMap[who].state = 'working';
          e.agentMap[who].bubble = `Running Playwright (${payload.testPhase || 'suite'})`;
        }
        e.log(who, `Playwright execution started (${payload.testPhase || 'suite'})`, 'test');
        break;
      }

      case 'tests.completed': {
        const total = Number(payload.total || 0);
        const passed = Number(payload.passed || 0);
        const failed = Number(payload.failed || 0);
        const testPhase = payload.testPhase || 'GREEN';
        const iter = e.iteration || 1;

        if (e.run && total > 0) {
          const synthTests = [];
          for (let i = 1; i <= total; i++) {
            const id = `TC-${String(i).padStart(2, '0')}`;
            const status =
              i <= passed
                ? 'green'
                : testPhase === 'RED'
                  ? 'red'
                  : 'failed';
            synthTests.push({
              id,
              ac: `AC-${String(i).padStart(2, '0')}`,
              story: 'US-01',
              iter,
              title: `Playwright check #${i} (${testPhase})`,
              status,
            });
          }
          e.run.tests = synthTests;
          e.emit('tests', e.run.tests);
        }
        e.emit('testrun', { label: testPhase, passed, failed });
        e.log(
          agentId || 'fajar',
          payload.executed
            ? `Playwright ${testPhase}: ${passed}/${total} passed (${failed} failed)`
            : `Playwright ${testPhase}: execution unavailable`,
          'test',
        );
        break;
      }

      case 'tdd.checked': {
        e.log(
          'qori',
          payload.tddVerified
            ? `Iteration ${payload.iteration}: RED-before-GREEN verified`
            : `Iteration ${payload.iteration}: ${payload.reason || 'TDD warning'}`,
          'test',
        );
        break;
      }

      case 'model.fallback': {
        const who = agentId || 'system';
        e.log(who, `Resilience fallback: ${payload.from} → ${payload.to}`, 'system');
        break;
      }

      case 'phase.completed': {
        const who = agentId || 'aria';
        e.log(who, String(payload.summary || `Phase ${envelope.phaseId} completed`), 'task');
        break;
      }

      case 'gate.opened': {
        this.applyGateOpened({
          gateId: String(payload.gateId || 'G?'),
          gateName: String(payload.gateName || payload.gateId || 'Gate Review'),
          phaseId: envelope.phaseId,
          attempt: Number(payload.attempt || 1),
          criteria: Array.isArray(payload.criteria) ? payload.criteria : [],
          summary: String(payload.summary || ''),
          blockers: Array.isArray(payload.blockers) ? payload.blockers : [],
          warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        });
        break;
      }

      case 'run.paused': {
        e.log('aria', `Paused at gate ${payload.gateId} — awaiting operator decision`, 'gate');
        break;
      }

      case 'gate.decided': {
        const gateId = String(payload.gateId || '');
        const decision = payload.decision === 'approve' ? 'passed' : 'failed';
        const note = String(payload.note || (decision === 'passed' ? 'Approved' : 'Rejected for rework'));
        const existing = e.gates.find((g) => g.id === gateId && g.result === 'in-review') || e.activeGate;
        if (existing) {
          e.closeGate(existing, decision, note);
        } else {
          e.log('aria', `Gate ${gateId} ${decision.toUpperCase()} — ${note}`, 'gate');
        }
        e.activeGate = null;
        this.pendingGate = null;
        this.onGateChange?.(null);
        for (const ag of e.agents) {
          if (ag.state === 'meeting') ag.state = 'idle';
          ag.bubble = '';
          e.sendTo(ag, ag.def.home);
        }
        break;
      }

      case 'run.resumed': {
        e.log('aria', `Resumed from ${payload.gateId} (${payload.decision})`, 'gate');
        break;
      }

      case 'run.completed': {
        this.pendingGate = null;
        this.onGateChange?.(null);
        if (this.activeRunId) {
          void this.syncArtifacts(this.activeRunId);
        }
        e.finish();
        this.closeStream();
        break;
      }

      case 'run.failed':
      case 'run.cancelled': {
        const msg = String(payload.error || payload.reason || 'Run stopped');
        this.handleTerminalFailure(msg, envelope.type === 'run.cancelled');
        break;
      }

      default:
        break;
    }

    return true;
  }

  applyGateOpened(info) {
    const e = this.engine;
    let g = e.gates.find((x) => x.id === info.gateId && x.result === 'in-review');
    if (!g) {
      g = e.openGate(info.gateId, info.gateName, info.criteria);
      e.emit('gate', g);
    }
    const committee = gateCommitteeFor(info.phaseId);
    committee.forEach((id, idx) => {
      const ag = e.agentMap[id];
      if (!ag) return;
      e.sendTo(ag, warSeat(idx));
      ag.state = 'meeting';
      ag.bubble = `Gate ${info.gateId} review`;
    });
    e.log('aria', `Gate ${info.gateId} (${info.gateName}) opened in War Room`, 'gate');
    this.pendingGate = info;
    this.onGateChange?.(info);
    if (this.activeRunId) {
      void this.syncArtifacts(this.activeRunId);
    }
  }

  handleTerminalFailure(message, cancelled = false) {
    const e = this.engine;
    this.pendingGate = null;
    this.onGateChange?.(null);
    this.closeStream();
    e.activeGate = null;
    e.status = 'idle';
    for (const ag of e.agents) {
      ag.state = 'idle';
      ag.bubble = '';
      e.sendTo(ag, ag.def.home);
    }
    e.log('system', `${cancelled ? 'Run cancelled' : 'Run failed'}: ${message}`, 'system');
    e.emit('status', e.status);
    this.onError?.(message, cancelled ? 499 : 500);
  }
}
