// Phase 9 verification suite:
// - StreamChunkNormalizer nested subgraph attribution, `agentId: null` on unknown namespaces,
//   payload minimization, and secret redaction
// - Real DeepAgents streaming through phases.ts, run-graph.ts, and runner.ts with delegation,
//   artifact writes, model fallback, gates, cancellation, and events.jsonl persistence
// - Authenticated SSE endpoint GET /api/runs/[id]/events: RBAC, Last-Event-ID replay,
//   retention-window `stream.gap`, slow-client buffer coalescing, and disconnect cleanup
// - LiveDriver + Engine + opt-in Live Mode: scripted mode preserved, SSE deduplication,
//   unknown-namespace safety, 3D delegation packets, War Room gate committee + approve,
//   artifact/playbook/test sync, and stream.gap snapshot resynchronization

import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';

import { app } from './helpers/next-app.ts';
import {
  EVENT_SCHEMA_VERSION,
  StreamChunkNormalizer,
  buildRedactedEnvelope,
} from '../lib/server/agents/events.ts';
import {
  publishRunEvent,
  getRetainedRunEvents,
  subscribeRunEvents,
  activeSubscriberCount,
  resetRunEventStore,
} from '../lib/server/agents/event-store.ts';
import { executeAgentRun, resumeRun } from '../lib/server/agents/runner.ts';
import { closeDb } from '../lib/server/db/client.ts';
import { Engine } from '../lib/office/sim/engine.js';
import { LiveDriver } from '../lib/office/sim/live-driver.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phase9-verify-'));
const RUNS_DIR = path.join(TMP, 'runs');
fs.mkdirSync(RUNS_DIR, { recursive: true });
process.env.DATABASE_URL = `file:${path.join(TMP, 'phase9.db')}`;
process.env.DEEPAGENTS_RUNS_DIR = RUNS_DIR;

const JSON_HEADERS = { 'content-type': 'application/json' };

function parseSseFrames(rawText) {
  const blocks = rawText.split('\n\n').map((b) => b.trim()).filter(Boolean);
  const frames = [];
  for (const block of blocks) {
    if (block.startsWith(':')) {
      frames.push({ comment: block.slice(1).trim() });
      continue;
    }
    let id = null;
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('id:')) id = line.slice(3).trim();
      else if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    frames.push({
      id: id !== null ? Number(id) : null,
      event,
      data: dataLines.length ? JSON.parse(dataLines.join('\n')) : null,
    });
  }
  return frames;
}

class DelegatingStreamingMockModel extends BaseChatModel {
  constructor(fields = {}) {
    super(fields);
    this.agentId = fields.agentId || 'aria';
    this.secret = fields.secret || 'sk-super-secret-live-9999';
    this.failOnce = Boolean(fields.failOnce);
    this.calls = 0;
  }

  _llmType() {
    return `mock-stream-${this.agentId}`;
  }

  bindTools() {
    return this;
  }

  withStructuredOutput() {
    return this;
  }

  async _generate() {
    this.calls += 1;
    if (this.failOnce && this.calls === 1) {
      throw new Error(`429 rate limited using key ${this.secret}`);
    }

    // Have Aria delegate once to Bima in requirements phase, then return structured PhaseOutput
    if (this.agentId === 'aria' && this.calls === 1) {
      return {
        generations: [
          {
            text: '',
            message: new AIMessage({
              content: `Delegating backlog synthesis (token ${this.secret} must never leak).`,
              tool_calls: [
                {
                  id: 'call_delegate_bima_1',
                  name: 'task',
                  args: {
                    subagent_type: 'bima',
                    description: `Draft requirements baseline without exposing ${this.secret}`,
                  },
                },
              ],
            }),
          },
        ],
      };
    }

    if (this.agentId === 'bima' && this.calls === 1) {
      return {
        generations: [
          {
            text: '',
            message: new AIMessage({
              content: 'Writing validated requirements artifact.',
              tool_calls: [
                {
                  id: 'call_write_req_1',
                  name: 'write_run_artifact',
                  args: {
                    filePath: 'requirements.json',
                    artifact: {
                      kind: 'requirements',
                      runId: 'live-run',
                      requestTitle: 'Live Streaming Office',
                      stories: [
                        {
                          id: 'US-1',
                          title: 'Stream live agent progress',
                          description: 'Operators see real-time redacted SSE updates in the 3D office.',
                          priority: 'P0',
                          acceptanceCriteriaIds: ['AC-1'],
                        },
                      ],
                    },
                  },
                },
              ],
            }),
          },
        ],
      };
    }

    return {
      generations: [
        {
          text: 'Completed.',
          message: new AIMessage({
            content: JSON.stringify({
              kind: 'phase-output',
              runId: 'live-run',
              phase: 'delivery',
              gatePassed: true,
              summary: 'Phase completed cleanly.',
              artifactPaths: [],
              nextPhase: null,
            }),
          }),
        },
      ],
    };
  }
}

test.afterAll(async () => {
  resetRunEventStore();
  await closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test.describe('Phase 9.1: Stream normalization, nested subgraphs, unknown namespaces, and redaction', () => {
  test('normalizes nested subgraph events, sets agentId=null for unknown namespaces, strips sensitive tool args, and redacts secrets', () => {
    const SECRET = 'sk-norm-secret-token-77778888';
    const normalizer = new StreamChunkNormalizer({
      phaseId: 'requirements',
      rootAgentId: 'aria',
      secrets: [SECRET],
    });

    // 1. Root agent message + task delegation to `bima`
    const rootDelegation = normalizer.ingest([
      [],
      'updates',
      {
        model_request: {
          messages: [
            new AIMessage({
              content: `Assigning requirements with ${SECRET}`,
              tool_calls: [
                {
                  id: 'tc_task_1',
                  name: 'task',
                  args: {
                    subagent_type: 'bima',
                    description: `Analyze requirements (${SECRET})`,
                    extraPromptDump: 'should not appear raw',
                  },
                },
              ],
            }),
          ],
        },
      },
    ]);

    expect(rootDelegation.some((e) => e.type === 'agent.delegated')).toBe(true);
    const delEv = rootDelegation.find((e) => e.type === 'agent.delegated');
    expect(delEv).toMatchObject({
      agentId: 'aria',
      parentAgentId: null,
      payload: {
        fromAgentId: 'aria',
        toAgentId: 'bima',
      },
    });
    expect(JSON.stringify(rootDelegation)).not.toContain(SECRET);
    expect(JSON.stringify(rootDelegation)).not.toContain('should not appear raw');

    // 2. Nested child subgraph (`["tools:abc"]`) identified via `lc_agent_name: "bima"` -> nested grandchild (`["tools:abc", "tools:def"]`) `lc_agent_name: "ayu"`
    const childMsg = normalizer.ingest([
      ['tools:abc'],
      'messages',
      [
        { content: 'Breaking down stories ', tool_calls: [] },
        { lc_agent_name: 'bima' },
      ],
    ]);
    expect(childMsg.some((e) => e.agentId === 'bima' && e.parentAgentId === 'aria')).toBe(true);

    const grandChildTool = normalizer.ingest([
      ['tools:abc', 'tools:def'],
      'messages',
      [
        {
          content: '',
          tool_calls: [
            {
              id: 'tc_write_1',
              name: 'write_file',
              args: {
                file_path: '/docs/stories.md',
                content: `TOP SECRET FILE BODY ${SECRET} THAT MUST NEVER STREAM`,
              },
            },
          ],
        },
        { lc_agent_name: 'ayu' },
      ],
    ]);
    const toolEv = grandChildTool.find((e) => e.type === 'agent.tool_called');
    expect(toolEv).toMatchObject({
      agentId: 'ayu',
      parentAgentId: 'bima',
      payload: { toolName: 'write_file', filePath: '/docs/stories.md' },
    });
    expect(JSON.stringify(grandChildTool)).not.toContain('TOP SECRET FILE BODY');
    expect(JSON.stringify(grandChildTool)).not.toContain(SECRET);

    // 3. Unknown subgraph namespace without a known office `lc_agent_name` MUST emit `agentId: null` (never invent an identity!)
    const unknownEvents = normalizer.ingest([
      ['mystery_middleware:999'],
      'messages',
      [
        { content: 'Internal middleware step completed.' },
        { lc_agent_name: 'not_an_office_agent' },
      ],
    ]);
    expect(unknownEvents.length).toBeGreaterThan(0);
    for (const ev of unknownEvents) {
      expect(ev.agentId).toBeNull();
      const env = buildRedactedEnvelope({ runId: 'r-test', seq: 1, event: ev, secrets: [SECRET] });
      expect(env.version).toBe(EVENT_SCHEMA_VERSION);
      expect(env.agentId).toBeNull();
    }
  });
});

test.describe('Phase 9.2: Real DeepAgents streaming run, fallback, gates, cancellation, and SSE endpoint', () => {
  test('streams real DeepAgents phase activity, delegation, artifact writes, fallback, and gates into events.jsonl without leaking secrets', async () => {
    const RUN_SECRET = 'sk-phase9-e2e-secret-42424242';
    let ariaUsedFallback = false;

    const config = {
      default: { provider: 'openai', model: 'mock-primary', apiKeyEnv: 'OPENAI_API_KEY' },
      agents: {
        aria: {
          provider: 'openai',
          model: 'mock-aria-primary',
          apiKeyEnv: 'OPENAI_API_KEY',
          fallback: { provider: 'anthropic', model: 'mock-aria-fallback', apiKeyEnv: 'OPENAI_API_KEY' },
        },
      },
    };

    const started = await executeAgentRun({
      title: 'Live Stream Verification App',
      details: 'Verify Phase 9 streaming end to end',
      iterations: 1,
      runsRoot: RUNS_DIR,
      config,
      env: { OPENAI_API_KEY: RUN_SECRET },
      maxRetries: 0,
      modelResolver: (agent, resolved) => {
        const isFallback = resolved?.binding.provider === 'anthropic';
        if (agent.id === 'aria' && !isFallback && !ariaUsedFallback) {
          ariaUsedFallback = true;
          return new DelegatingStreamingMockModel({ agentId: 'aria', secret: RUN_SECRET, failOnce: true });
        }
        return new DelegatingStreamingMockModel({ agentId: agent.id, secret: RUN_SECRET, failOnce: false });
      },
    });

    expect(started.run.status).toBe('awaiting_approval');
    expect(started.awaitingGate?.gateId).toBe('G1');

    const runId = started.run.runId;
    const retained = getRetainedRunEvents(runId, { runDir: path.join(RUNS_DIR, runId) });
    expect(retained.events.length).toBeGreaterThan(5);

    // Sequences are strictly 1..N
    expect(retained.events.map((e) => e.seq)).toEqual(
      Array.from({ length: retained.events.length }, (_, i) => i + 1),
    );

    const types = new Set(retained.events.map((e) => e.type));
    expect(types.has('run.started')).toBe(true);
    expect(types.has('phase.started')).toBe(true);
    expect(types.has('model.fallback')).toBe(true);
    expect(types.has('agent.delegated')).toBe(true);
    expect(types.has('artifact.written')).toBe(true);
    expect(types.has('gate.opened')).toBe(true);
    expect(types.has('run.paused')).toBe(true);

    // Approve all remaining gates to completion and verify continuous sequence numbering
    let current = started;
    while (current.run.status === 'awaiting_approval' && current.awaitingGate) {
      current = await resumeRun({
        runId,
        gateId: current.awaitingGate.gateId,
        decision: 'approve',
        reviewer: 'qa.operator',
        note: 'looks good',
        runsRoot: RUNS_DIR,
        config,
        env: { OPENAI_API_KEY: RUN_SECRET },
        modelResolver: (agent) => new DelegatingStreamingMockModel({ agentId: agent.id, secret: RUN_SECRET }),
      });
    }
    expect(current.run.status).toBe('completed');

    const finalRetained = getRetainedRunEvents(runId, { runDir: path.join(RUNS_DIR, runId) });
    expect(finalRetained.terminal).toBe(true);
    expect(finalRetained.events.at(-1)?.type).toBe('run.completed');

    const diskLines = fs
      .readFileSync(path.join(RUNS_DIR, runId, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(diskLines.at(-1)?.type).toBe('run.completed');
    expect(fs.readFileSync(path.join(RUNS_DIR, runId, 'events.jsonl'), 'utf8')).not.toContain(RUN_SECRET);
  });

  test('SSE endpoint enforces auth, replays Last-Event-ID without duplicates, signals retention stream.gap, coalesces slow clients, and cleans up disconnects', async () => {
    resetRunEventStore();

    // Create a minimal run directory so GET /api/runs/[id]/events finds the run
    const runId = '2026-12-04T07-30-00-sse-contract-run-0001';
    const runDir = path.join(RUNS_DIR, runId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'run.json'),
      JSON.stringify({
        runId,
        title: 'SSE Contract Run',
        requestType: 'new-app',
        details: '',
        iterations: 1,
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        currentGateId: null,
        gates: [],
        phases: [],
        artifacts: [],
      }),
    );

    // 1. Auth enforcement when auth is configured
    const prevAdmin = process.env.DEEPAGENTS_ADMIN_USER;
    const prevHash = process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH;
    const prevSecret = process.env.DEEPAGENTS_SESSION_SECRET;
    process.env.DEEPAGENTS_ADMIN_USER = 'admin';
    process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH =
      'scrypt$00112233445566778899aabbccddeeff$00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
    process.env.DEEPAGENTS_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      const unauthRes = await app.request(`/api/runs/${runId}/events`, { auth: false });
      expect(unauthRes.status).toBe(401);
    } finally {
      if (prevAdmin === undefined) delete process.env.DEEPAGENTS_ADMIN_USER;
      else process.env.DEEPAGENTS_ADMIN_USER = prevAdmin;
      if (prevHash === undefined) delete process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH;
      else process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH = prevHash;
      if (prevSecret === undefined) delete process.env.DEEPAGENTS_SESSION_SECRET;
      else process.env.DEEPAGENTS_SESSION_SECRET = prevSecret;
    }

    // 2. Bounded retention (limit=5) + Last-Event-ID gap signaling + terminal stream completion
    for (let i = 1; i <= 8; i++) {
      publishRunEvent(
        runId,
        {
          type: 'agent.working',
          phaseId: 'intake',
          agentId: 'aria',
          parentAgentId: null,
          namespace: [],
          payload: { stepIndex: i, summary: `step ${i}` },
        },
        { runDir, retentionLimit: 5 },
      );
    }
    publishRunEvent(
      runId,
      {
        type: 'run.completed',
        phaseId: 'release',
        agentId: 'aria',
        parentAgentId: null,
        namespace: [],
        payload: { status: 'completed' },
      },
      { runDir, retentionLimit: 5 },
    );

    // Retained window now holds seq 5..9. Reconnecting with Last-Event-ID: 2 must receive stream.gap + 5..9!
    const gapRes = await app.request(`/api/runs/${runId}/events`, {
      headers: { 'last-event-id': '2' },
    });
    expect(gapRes.status).toBe(200);
    expect(gapRes.headers.get('content-type')).toContain('text/event-stream');
    const gapFrames = parseSseFrames(await gapRes.text()).filter((f) => !f.comment);
    expect(gapFrames[0].event).toBe('stream.gap');
    expect(gapFrames[0].data.payload).toMatchObject({
      reason: 'retention_window_exceeded',
      requestedAfterSeq: 2,
      earliestRetainedSeq: 5,
      missedCount: 2,
    });
    expect(gapFrames.slice(1).map((f) => f.id)).toEqual([5, 6, 7, 8, 9]);

    // Reconnecting with Last-Event-ID: 6 replays strictly 7, 8, 9 without gap or duplicates
    const replayRes = await app.request(`/api/runs/${runId}/events`, {
      headers: { 'last-event-id': '6' },
    });
    const replayFrames = parseSseFrames(await replayRes.text()).filter((f) => !f.comment);
    expect(replayFrames.map((f) => f.id)).toEqual([7, 8, 9]);

    // 3. Slow-client queue overflow coalescing + disconnect cleanup
    const liveRunId = '2026-12-04T07-31-00-slow-client-run-0002';
    const liveSub = subscribeRunEvents(liveRunId, { maxClientQueue: 4, closeOnTerminal: true });
    expect(activeSubscriberCount(liveRunId)).toBe(1);

    // Flood 10 events before reading a single frame
    for (let i = 1; i <= 10; i++) {
      publishRunEvent(liveRunId, {
        type: 'agent.message',
        phaseId: 'build',
        agentId: 'joko',
        parentAgentId: 'eka',
        namespace: ['tools:1'],
        payload: { text: `chunk ${i}` },
      });
    }

    const drained = [];
    for (let i = 0; i < 4; i++) {
      const item = await liveSub.next();
      if (item.done) break;
      drained.push(item.value);
    }
    expect(drained[0].type).toBe('stream.gap');
    expect(drained[0].payload.reason).toBe('slow_client_buffer_overflow');
    expect(drained.at(-1)?.seq).toBe(10);

    // Disconnect cleanup via AbortController on actual SSE route
    const liveRunDir = path.join(RUNS_DIR, liveRunId);
    fs.mkdirSync(liveRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(liveRunDir, 'run.json'),
      JSON.stringify({
        runId: liveRunId,
        title: 'Disconnect Run',
        requestType: 'new-app',
        details: '',
        iterations: 1,
        status: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        currentGateId: null,
        gates: [],
        phases: [],
        artifacts: [],
      }),
    );

    liveSub.close();
    expect(activeSubscriberCount(liveRunId)).toBe(0);

    const abortCtl = new AbortController();
    const sseRes = await app.request(`/api/runs/${liveRunId}/events?afterSeq=10`, {
      signal: abortCtl.signal,
    });
    const reader = sseRes.body.getReader();
    await reader.read(); // reads initial ': connected' comment, registering subscriber
    expect(activeSubscriberCount(liveRunId)).toBe(1);

    abortCtl.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 30));
    expect(activeSubscriberCount(liveRunId)).toBe(0);
  });
});

test.describe('Phase 9.3: LiveDriver + Engine mapping while preserving scripted mode', () => {
  test('scripted Engine mode stays intact while LiveDriver maps SSE delegations, unknown namespaces, artifacts, tests, gates, deduplication, and stream.gap resync', async () => {
    // 1. Scripted mode continues to work deterministically
    const simEngine = new Engine();
    simEngine.start({ type: 'new', title: 'Scripted Baseline', details: 'Check scripted mode', iterations: 1, seed: 's1', inject: false });
    simEngine.fastForward();
    expect(simEngine.status).toBe('complete');
    expect(simEngine.gates.every((g) => g.result === 'passed')).toBe(true);

    // 2. LiveDriver against mock EventSource + fetch handlers
    const liveEngine = new Engine();
    const observedGates = [];
    const observedErrors = [];

    class FakeEventSource {
      static latest = null;
      constructor(url) {
        this.url = url;
        this.listeners = new Map();
        this.closed = false;
        FakeEventSource.latest = this;
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, []);
        this.listeners.get(type).push(fn);
      }
      emit(type, envelope) {
        if (this.closed) return;
        const handlers = this.listeners.get(type) || [];
        const evt = { lastEventId: String(envelope.seq ?? ''), data: JSON.stringify(envelope) };
        for (const fn of handlers) fn(evt);
      }
      close() {
        this.closed = true;
      }
    }

    const postedUrls = [];
    const mockFetch = async (url, init = {}) => {
      postedUrls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url === '/api/runs' && init.method === 'POST') {
        return new Response(
          JSON.stringify({
            ok: true,
            status: 'started',
            run: { runId: 'live-office-run-1', status: 'running', iterations: 1, gates: [], artifacts: [] },
          }),
          { status: 202, headers: JSON_HEADERS },
        );
      }
      if (url === '/api/runs/live-office-run-1/artifacts') {
        return new Response(
          JSON.stringify({
            ok: true,
            artifacts: [
              { path: 'requirements.json', valid: true, kind: 'requirements' },
              { path: 'architecture.json', valid: true, kind: 'architecture' },
            ],
            playbook: {
              markdown: '# Live Playbook\n\nStreamed from real artifacts.',
              feature: 'Feature: Live Streaming',
              spec: "test('live spec', async () => {});",
              config: 'export default {};',
            },
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      if (url === '/api/runs/live-office-run-1/gate' && init.method === 'POST') {
        return new Response(JSON.stringify({ ok: true, status: 'resumed' }), { status: 202, headers: JSON_HEADERS });
      }
      if (url === '/api/runs/live-office-run-1') {
        return new Response(
          JSON.stringify({
            ok: true,
            run: {
              runId: 'live-office-run-1',
              status: 'awaiting_approval',
              currentGateId: 'G2',
              gates: [
                { id: 'G1', title: 'Requirements Baseline', phaseId: 'requirements', status: 'approved', attempts: 1 },
                { id: 'G2', title: 'Architecture & Design', phaseId: 'design', status: 'awaiting_approval', attempts: 1 },
              ],
              phases: [
                { id: 'intake', status: 'completed' },
                { id: 'requirements', status: 'completed' },
                { id: 'design', status: 'completed' },
              ],
              artifacts: [],
            },
          }),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const driver = new LiveDriver(liveEngine, {
      fetchImpl: mockFetch,
      EventSourceImpl: FakeEventSource,
      onGateChange: (gate) => observedGates.push(gate),
      onError: (err) => observedErrors.push(err),
    });

    await driver.startRun({ type: 'new', title: 'Live ERP Portal', details: 'Stream to 3D office', iterations: 1 });
    expect(liveEngine.run.live).toBe(true);
    expect(liveEngine.status).toBe('running');
    expect(FakeEventSource.latest.url).toContain('/api/runs/live-office-run-1/events');

    const es = FakeEventSource.latest;

    // Emit phase.started + delegation aria -> bima + duplicate seq=2 (must be ignored!)
    es.emit('phase.started', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 1,
      ts: new Date().toISOString(),
      type: 'phase.started',
      phaseId: 'requirements',
      agentId: 'aria',
      parentAgentId: null,
      namespace: [],
      payload: { phaseId: 'requirements' },
    });
    const delEnvelope = {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 2,
      ts: new Date().toISOString(),
      type: 'agent.delegated',
      phaseId: 'requirements',
      agentId: 'aria',
      parentAgentId: null,
      namespace: [],
      payload: { fromAgentId: 'aria', toAgentId: 'bima', taskSummary: 'Author stories' },
    };
    es.emit('agent.delegated', delEnvelope);
    es.emit('agent.delegated', delEnvelope); // duplicate seq=2!

    expect(driver.duplicatesIgnored).toBe(1);
    expect(liveEngine.agentMap.bima.state).toBe('working');

    // Unknown namespace event (`agentId: null`) must NOT throw or invent an agent
    es.emit('agent.message', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 3,
      ts: new Date().toISOString(),
      type: 'agent.message',
      phaseId: 'requirements',
      agentId: null,
      parentAgentId: null,
      namespace: ['unknown_subgraph:1'],
      payload: { text: 'Subgraph checkpoint step' },
    });
    expect(observedErrors).toHaveLength(0);

    // Artifact written -> triggers async sync of PLAYBOOK.md + liveScenario
    es.emit('artifact.written', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 4,
      ts: new Date().toISOString(),
      type: 'artifact.written',
      phaseId: 'requirements',
      agentId: 'bima',
      parentAgentId: 'aria',
      namespace: ['tools:1'],
      payload: { path: 'requirements.json', kind: 'requirements' },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(liveEngine.markdown).toContain('# Live Playbook');
    expect(liveEngine.scenario().spec).toContain('live spec');

    // Tests completed -> populates live tests in Engine (RED baseline)
    es.emit('tests.completed', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 5,
      ts: new Date().toISOString(),
      type: 'tests.completed',
      phaseId: 'iteration-1',
      agentId: 'fajar',
      parentAgentId: 'qori',
      namespace: ['tools:2'],
      payload: { specPath: 'playwright/tests.spec.js', testPhase: 'RED', passed: 2, failed: 1, total: 3 },
    });
    expect(liveEngine.run.tests).toHaveLength(3);
    expect(liveEngine.run.tests.filter((t) => t.status === 'green')).toHaveLength(2);
    expect(liveEngine.run.tests.filter((t) => t.status === 'red')).toHaveLength(1);

    // Gate opened -> convenes War Room committee & notifies UI
    es.emit('gate.opened', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 6,
      ts: new Date().toISOString(),
      type: 'gate.opened',
      phaseId: 'requirements',
      agentId: 'aria',
      parentAgentId: null,
      namespace: [],
      payload: { gateId: 'G1', gateName: 'Requirements Baseline', attempt: 1, summary: 'Ready for review' },
    });
    expect(driver.pendingGate?.gateId).toBe('G1');
    expect(liveEngine.agentMap.aria.state).toBe('meeting');
    expect(liveEngine.agentMap.sekar.state).toBe('meeting');

    await driver.submitGateDecision('approve', 'Ship requirements');
    expect(postedUrls.some((p) => p.url === '/api/runs/live-office-run-1/gate' && p.body?.decision === 'approve')).toBe(true);

    // stream.gap -> triggers snapshot resync from GET /api/runs/live-office-run-1 (which reports G1 approved & G2 open!)
    es.emit('stream.gap', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 12,
      ts: new Date().toISOString(),
      type: 'stream.gap',
      phaseId: null,
      agentId: null,
      parentAgentId: null,
      namespace: [],
      payload: { reason: 'retention_window_exceeded', missedCount: 5 },
    });
    await new Promise((r) => setTimeout(r, 25));
    expect(driver.gapsObserved).toBe(1);
    expect(liveEngine.gates.find((g) => g.id === 'G1')?.result).toBe('passed');
    expect(driver.pendingGate?.gateId).toBe('G2');

    // Terminal run.completed -> closes EventSource, marks Engine 'complete'
    es.emit('run.completed', {
      version: '1.0',
      runId: 'live-office-run-1',
      seq: 13,
      ts: new Date().toISOString(),
      type: 'run.completed',
      phaseId: 'release',
      agentId: 'aria',
      parentAgentId: null,
      namespace: [],
      payload: { status: 'completed' },
    });
    expect(liveEngine.status).toBe('complete');
    expect(es.closed).toBe(true);
    driver.dispose();
  });

  test('async POST /api/runs returns 202 and POST /api/runs/[id]/cancel emits run.cancelled over SSE', async () => {
    // Pause a real run at G1, then cancel via HTTP route and verify run.cancelled streams over SSE
    const paused = await executeAgentRun({
      title: 'Cancellable SSE Run',
      iterations: 1,
      runsRoot: RUNS_DIR,
      config: { default: { provider: 'openai', model: 'mock', apiKeyEnv: 'OPENAI_API_KEY' } },
      env: { OPENAI_API_KEY: 'sk-cancel-secret-0000' },
      modelResolver: (agent) => new DelegatingStreamingMockModel({ agentId: agent.id, secret: 'sk-cancel-secret-0000' }),
    });
    expect(paused.run.status).toBe('awaiting_approval');

    const cancelRes = await app.request(`/api/runs/${paused.run.runId}/cancel`, {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify({ reason: 'Operator clicked Reset in 3D office' }),
    });
    expect(cancelRes.status).toBe(200);

    const sseAfterCancel = await app.request(`/api/runs/${paused.run.runId}/events?afterSeq=0`);
    expect(sseAfterCancel.status).toBe(200);
    const frames = parseSseFrames(await sseAfterCancel.text()).filter((f) => !f.comment);
    expect(frames.at(-1)?.event).toBe('run.cancelled');
    expect(frames.at(-1)?.data?.payload?.reason).toContain('Operator clicked Reset');
    expect(JSON.stringify(frames)).not.toContain('sk-cancel-secret-0000');
  });
});
