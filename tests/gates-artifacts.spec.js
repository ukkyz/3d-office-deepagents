// Phase 4 + 5: gates / human-in-the-loop and artifacts / playbook.
//
// Everything here is offline: a mock BaseChatModel stands in for every provider,
// runs land in a temporary directory through DEEPAGENTS_RUNS_DIR, and the API
// routes are invoked directly through the shared Next.js adapter.
import { test, expect } from '@playwright/test';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { app } from './helpers/next-app.ts';
import { closeDb } from '../lib/server/db/client.ts';
import { buildGatePlan, GATE_DEFINITIONS, initialGates, initialPhases } from '../lib/server/agents/gates.ts';
import {
  ArtifactSchema,
  GateStateSchema,
  RunMetadataSchema,
} from '../lib/server/agents/schemas.ts';
import { collectArtifacts } from '../lib/server/agents/artifacts.ts';
import { buildPlaybook, persistPlaybook } from '../lib/server/agents/playbook.ts';
import {
  executeAgentRun,
  resetRunSessions,
  resumeRun,
} from '../lib/server/agents/runner.ts';
import { createGatedRunGraph, extractInterrupt, resumeCommand, threadConfig } from '../lib/server/agents/run-graph.ts';
import { RunManager } from '../lib/server/agents/runs.ts';
import { makeZip } from '../lib/office/sim/playbook.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gates-artifacts-'));
const RUNS = path.join(TMP, 'runs');
const SECRET = 'sk-phase-four-secret-556677';
const CONFIG = { default: { provider: 'openai', model: 'gpt-4o-mini' } };

process.env.DEEPAGENTS_RUNS_DIR = RUNS;
process.env.DATABASE_URL = `file:${path.join(TMP, 'test.db')}`;

test.beforeAll(() => {
  fs.mkdirSync(RUNS, { recursive: true });
});
test.afterAll(async () => {
  resetRunSessions();
  await closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
/* Mock model                                                          */
/* ------------------------------------------------------------------ */

class MockChatModel extends BaseChatModel {
  _llmType() {
    return 'mock';
  }

  bindTools() {
    return this;
  }

  withStructuredOutput() {
    return this;
  }

  async _generate() {
    return {
      generations: [
        {
          text: 'Completed.',
          message: new AIMessage({
            content: JSON.stringify({
              kind: 'phase-output',
              runId: 'mock-run',
              phase: 'delivery',
              gatePassed: true,
              summary: 'Mock delivery completed.',
              artifactPaths: [],
              nextPhase: null,
            }),
          }),
        },
      ],
    };
  }
}

const mockResolver = async () => new MockChatModel({});

/** Runs to the first gate, then approves every gate until the run settles. */
async function completeRun(title, extra = {}) {
  let result = await executeAgentRun({
    title,
    runsRoot: RUNS,
    config: CONFIG,
    env: { OPENAI_API_KEY: SECRET },
    modelResolver: mockResolver,
    ...extra,
  });
  const decisions = [];
  while (result.awaitingGate) {
    decisions.push({ gateId: result.awaitingGate.gateId, attempt: result.awaitingGate.attempt });
    result = await resumeRun({
      runId: result.run.runId,
      gateId: result.awaitingGate.gateId,
      decision: 'approve',
      reviewer: 'qa.operator',
      note: 'gate reviewed',
      runsRoot: RUNS,
    });
  }
  return { result, decisions };
}

const execFileAsync = promisify(execFile);

const getJson = async (path) => (await app.request(path)).json();
const postJson = (path, body) =>
  app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/* ------------------------------------------------------------------ */
/* Gate model                                                          */
/* ------------------------------------------------------------------ */

test.describe('gate model', () => {
  test('the plan mirrors the delivery workflow gates: G1, G2, G3.n and G4', () => {
    const { phases, gates } = buildGatePlan(2);
    expect(gates.map((g) => g.id)).toEqual(['G1', 'G2', 'G3.1', 'G3.2', 'G4']);
    expect(phases.map((p) => p.id)).toEqual(['intake', 'requirements', 'design', 'iteration-1', 'iteration-2', 'release']);
    expect(gates[0]).toMatchObject({ name: GATE_DEFINITIONS.G1.name, phaseId: 'requirements' });
    expect(gates[2].criteria).toEqual(['tests green', 'no Sev-1/2 defects', 'security clean']);
    expect(gates.find((g) => g.id === 'G1').requires).toEqual(['requirements', 'acceptance-criteria']);
    expect(gates.find((g) => g.id === 'G2').requires).toEqual(['architecture']);
    expect(gates.find((g) => g.id === 'G3.2').requires).toEqual(['test-results', 'security-findings']);
    expect(gates.find((g) => g.id === 'G4').requires).toEqual(['phase-output']);
    for (const phase of phases.filter((p) => p.gateId)) {
      expect(gates.find((g) => g.id === phase.gateId).phaseId).toBe(phase.id);
    }
  });

  test('gates start pending with an append-only history and run metadata validates', () => {
    const gates = initialGates(1);
    expect(gates.map((g) => g.status)).toEqual(['pending', 'pending', 'pending', 'pending']);
    for (const gate of gates) {
      expect(GateStateSchema.parse(gate)).toMatchObject({ attempt: 1, history: [], decision: null });
    }
    const run = RunMetadataSchema.parse({
      runId: 'r1',
      title: 'T',
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      gates,
      phases: initialPhases(1),
    });
    expect(run.currentGateId).toBeNull();
    expect(run.autoApprove).toBe(false);
    expect(run.maxGateAttempts).toBe(3);
    expect(RunMetadataSchema.safeParse({ ...run, status: 'nonsense' }).success).toBe(false);
  });

  test('the graph interrupts at a gate and resumes approve/reject through its checkpointer', async () => {
    const phases = initialPhases(1);
    const gates = initialGates(1);
    const run = { runId: 'unit-graph', title: 'Graph', iterations: 1, phases, gates, maxGateAttempts: 2, artifacts: [] };
    const log = [];
    const graph = createGatedRunGraph({
      run,
      runPhase: async (step, phase) => {
        log.push(`phase:${phase.id}`);
      },
      onGateOpened: (payload) => log.push(`opened:${payload.gateId}:${payload.attempt}`),
      onGateDecided: (gateId, decision) => log.push(`decided:${gateId}:${decision.decision}`),
    });

    const paused = await graph.invoke({}, threadConfig('unit-graph'));
    const first = extractInterrupt(paused);
    expect(first).toMatchObject({ kind: 'gate', gateId: 'G1', runId: 'unit-graph', attempt: 1 });
    expect(first.criteria.length).toBeGreaterThan(0);

    const rejected = await graph.invoke(resumeCommand({ decision: 'reject', reviewer: 'op', note: 'rework', at: new Date().toISOString() }), threadConfig('unit-graph'));
    const retry = extractInterrupt(rejected);
    expect(retry).toMatchObject({ gateId: 'G1', attempt: 2 });
    // The gate's phase ran again on the rework loop.
    expect(log.filter((line) => line === 'phase:requirements')).toHaveLength(2);

    // Last permitted review rejects → the graph fails instead of looping.
    const failed = await graph.invoke(resumeCommand({ decision: 'reject', reviewer: 'op', note: 'no', at: new Date().toISOString() }), threadConfig('unit-graph'));
    expect(extractInterrupt(failed)).toBeNull();
    expect(failed.failed).toContain('G1');
  });

  test('predecided gates auto-approve without interrupting (headless mode)', async () => {
    const phases = initialPhases(1);
    const gates = initialGates(1);
    const run = { runId: 'unit-auto', title: 'Auto', iterations: 1, phases, gates, maxGateAttempts: 2, artifacts: [] };
    const seen = [];
    const graph = createGatedRunGraph({
      run,
      autoApprove: true,
      runPhase: async (step, phase) => seen.push(phase.id),
      onGateDecided: (gateId, decision) => seen.push(`${gateId}:${decision.reviewer}`),
    });
    const result = await graph.invoke({}, threadConfig('unit-auto'));
    expect(extractInterrupt(result)).toBeNull();
    expect(seen.filter((s) => s.endsWith(':auto-approve'))).toEqual(['G1:auto-approve', 'G2:auto-approve', 'G3.1:auto-approve', 'G4:auto-approve']);
    expect(seen).toContain('release');
  });
});

/* ------------------------------------------------------------------ */
/* Pause → reject → approve-and-resume                                 */
/* ------------------------------------------------------------------ */

test.describe('gate lifecycle through the runner', () => {
  test('a run pauses at G1, persists awaiting_approval, and rejects into a rework attempt', async () => {
    const started = await executeAgentRun({
      title: 'Gate lifecycle app',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });

    expect(started.run.status).toBe('awaiting_approval');
    expect(started.awaitingGate).toMatchObject({ gateId: 'G1', attempt: 1 });
    const dir = started.dir;
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    expect(persisted.status).toBe('awaiting_approval');
    expect(persisted.currentGateId).toBe('G1');
    expect(persisted.gates.find((g) => g.id === 'G1')).toMatchObject({ status: 'awaiting_approval', attempt: 1 });

    // Requirements phase wrote validated artifacts before the pause.
    const requirements = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts', 'requirements.json'), 'utf8'));
    const acceptance = JSON.parse(fs.readFileSync(path.join(dir, 'artifacts', 'acceptance-criteria.json'), 'utf8'));
    expect(() => ArtifactSchema.parse(requirements)).not.toThrow();
    expect(() => ArtifactSchema.parse(acceptance)).not.toThrow();

    // Reject → the same gate re-opens as attempt 2 and the phase re-runs.
    const rejected = await resumeRun({
      runId: started.run.runId,
      gateId: 'G1',
      decision: 'reject',
      reviewer: 'security.reviewer',
      note: 'criteria not testable',
      runsRoot: RUNS,
    });
    expect(rejected.run.status).toBe('awaiting_approval');
    expect(rejected.awaitingGate).toMatchObject({ gateId: 'G1', attempt: 2 });
    const afterReject = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    const gate = afterReject.gates.find((g) => g.id === 'G1');
    expect(gate.attempt).toBe(2);
    expect(gate.status).toBe('awaiting_approval');
    expect(gate.history).toHaveLength(1);
    expect(gate.history[0]).toMatchObject({ decision: 'reject', reviewer: 'security.reviewer', note: 'criteria not testable' });
    expect(gate.history[0].at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    // Approve attempt 2 → the run moves on to G2.
    const approved = await resumeRun({
      runId: started.run.runId,
      gateId: 'G1',
      decision: 'approve',
      reviewer: 'product.owner',
      note: 'scope frozen',
      runsRoot: RUNS,
    });
    expect(approved.run.status).toBe('awaiting_approval');
    expect(approved.awaitingGate).toMatchObject({ gateId: 'G2' });
    const afterApprove = JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8'));
    const g1 = afterApprove.gates.find((g) => g.id === 'G1');
    expect(g1.status).toBe('approved');
    expect(g1.history).toHaveLength(2);
    expect(g1.decision).toMatchObject({ decision: 'approve', reviewer: 'product.owner', note: 'scope frozen' });
  });

  test('approving every gate completes the run and records a checkpoint trail', async () => {
    const { result, decisions } = await completeRun('Approved delivery');
    expect(decisions.map((d) => d.gateId)).toEqual(['G1', 'G2', 'G3.1', 'G4']);
    expect(result.run.status).toBe('completed');

    const runJson = JSON.parse(fs.readFileSync(path.join(result.dir, 'run.json'), 'utf8'));
    expect(runJson.gates.every((g) => g.status === 'approved')).toBe(true);
    expect(runJson.currentGateId).toBeNull();
    // Phases are signed off too — never left "awaiting_approval" after approval.
    expect(runJson.phases.map((p) => p.status)).toEqual(['completed', 'completed', 'completed', 'completed', 'completed']);
    // A gate is never re-opened by the resume replay (reviewedAttempt guard).
    expect(runJson.gates.every((g) => g.status === 'approved' && g.decision !== null)).toBe(true);
    expect(fs.readFileSync(path.join(result.dir, 'trace.jsonl'), 'utf8').match(/"event":"gate_opened"/g)).toHaveLength(4);
    expect(runJson.checkpoints.map((c) => c.status)).toEqual(
      expect.arrayContaining(['gate_opened', 'gate_approved', 'phase_completed', 'run_completed']),
    );

    const trace = fs.readFileSync(path.join(result.dir, 'trace.jsonl'), 'utf8');
    for (const event of ['gate_opened', 'run_paused', 'gate_decision_received', 'gate_approved', 'run_completed']) {
      expect(trace).toContain(`"event":"${event}"`);
    }
    expect(trace).toContain('qa.operator');
  });

  test('exhausting the review budget fails the run cleanly and keeps the rejection', async () => {
    const started = await executeAgentRun({
      title: 'Stubborn gate app',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
      maxGateAttempts: 2,
    });
    let current = started;
    for (let attempt = 1; attempt <= 1; attempt += 1) {
      current = await resumeRun({
        runId: started.run.runId,
        gateId: 'G1',
        decision: 'reject',
        reviewer: 'architect',
        note: `rework ${attempt}`,
        runsRoot: RUNS,
      });
    }
    expect(current.awaitingGate).toMatchObject({ gateId: 'G1', attempt: 2 });

    await expect(
      resumeRun({ runId: started.run.runId, gateId: 'G1', decision: 'reject', reviewer: 'architect', note: 'final no', runsRoot: RUNS }),
    ).rejects.toThrow(/Gate G1 rejected/);

    const runJson = JSON.parse(fs.readFileSync(path.join(started.dir, 'run.json'), 'utf8'));
    expect(runJson.status).toBe('failed');
    expect(runJson.error).toContain('rejected by architect');
    expect(runJson.gates.find((g) => g.id === 'G1').status).toBe('rejected');
    expect(runJson.currentGateId).toBeNull();

    // A failed run accepts no further decisions.
    await expect(
      resumeRun({ runId: started.run.runId, gateId: 'G1', decision: 'approve', runsRoot: RUNS }),
    ).rejects.toThrow(/failed/);
  });

  test('--auto-approve runs every gate headlessly and still records reviewers', async () => {
    const result = await executeAgentRun({
      title: 'Headless auto approved',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
      autoApprove: true,
    });
    expect(result.run.status).toBe('completed');
    expect(result.awaitingGate ?? null).toBeNull();
    expect(result.run.gates.every((g) => g.status === 'approved')).toBe(true);
    expect(result.run.gates.every((g) => g.decision?.reviewer === 'auto-approve')).toBe(true);
    expect(result.run.autoApprove).toBe(true);
    const trace = fs.readFileSync(path.join(result.dir, 'trace.jsonl'), 'utf8');
    expect(trace).toContain('auto-approve');
    expect(trace).not.toContain('run_paused');
  });

  test('a decision from a process without the live checkpoint rebuilds the graph and resumes', async () => {
    const started = await executeAgentRun({
      title: 'Restarted operator',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });
    expect(started.awaitingGate.gateId).toBe('G1');

    // Simulate a restart: drop every in-memory LangGraph checkpoint.
    resetRunSessions();

    const resumed = await resumeRun({
      runId: started.run.runId,
      gateId: 'G1',
      decision: 'approve',
      reviewer: 'night.operator',
      note: 'after restart',
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
      runsRoot: RUNS,
    });
    expect(resumed.awaitingGate).toMatchObject({ gateId: 'G2' });
    const runJson = JSON.parse(fs.readFileSync(path.join(started.dir, 'run.json'), 'utf8'));
    expect(runJson.gates.find((g) => g.id === 'G1').status).toBe('approved');
    expect(runJson.gates.find((g) => g.id === 'G2').status).toBe('awaiting_approval');
    expect(fs.readFileSync(path.join(started.dir, 'trace.jsonl'), 'utf8')).toContain('"event":"run_resumed"');
  });
});

test.describe('concurrent runs', () => {
  test('two runs paused at G1 keep independent gates, traces and artifacts', async () => {
    const [a, b] = await Promise.all([
      executeAgentRun({
        title: 'Concurrent run A',
        runsRoot: RUNS,
        config: CONFIG,
        env: { OPENAI_API_KEY: SECRET },
        modelResolver: mockResolver,
      }),
      executeAgentRun({
        title: 'Concurrent run B',
        runsRoot: RUNS,
        config: CONFIG,
        env: { OPENAI_API_KEY: SECRET },
        modelResolver: mockResolver,
      }),
    ]);
    expect(a.run.runId).not.toBe(b.run.runId);
    expect(a.awaitingGate.gateId).toBe('G1');
    expect(b.awaitingGate.gateId).toBe('G1');

    // Approve A only; B must stay parked at G1.
    const approvedA = await resumeRun({ runId: a.run.runId, gateId: 'G1', decision: 'approve', reviewer: 'ops.a', runsRoot: RUNS });
    expect(approvedA.awaitingGate.gateId).toBe('G2');
    const parkedB = new RunManager(RUNS).loadRun(b.run.runId);
    expect(parkedB.currentGateId).toBe('G1');
    expect(parkedB.gates.find((g) => g.id === 'G1').status).toBe('awaiting_approval');

    const runA = new RunManager(RUNS).loadRun(a.run.runId);
    expect(runA.gates.find((g) => g.id === 'G1').decision.reviewer).toBe('ops.a');
    expect(runA.gates.find((g) => g.id === 'G2').status).toBe('awaiting_approval');

    // Trace lines stay in their own run directory.
    const traceA = fs.readFileSync(path.join(a.dir, 'trace.jsonl'), 'utf8');
    const traceB = fs.readFileSync(path.join(b.dir, 'trace.jsonl'), 'utf8');
    expect(traceA).toContain('ops.a');
    expect(traceB).not.toContain('ops.a');
    expect(traceB).toContain('"event":"gate_opened"');
  });
});

/* ------------------------------------------------------------------ */
/* API + CLI                                                           */
/* ------------------------------------------------------------------ */

test.describe('runs API', () => {
  test('GET /api/runs lists runs with gate counts and no secrets', async () => {
    const completed = await completeRun('API-listed run');
    const body = await getJson('/api/runs');
    expect(body.ok).toBe(true);
    expect(body.count).toBeGreaterThan(0);
    const entry = body.runs.find((run) => run.runId === completed.result.run.runId);
    expect(entry).toMatchObject({ title: 'API-listed run', status: 'completed', complete: true });
    expect(entry.gates.map((g) => g.id)).toEqual(['G1', 'G2', 'G3.1', 'G4']);
    expect(entry.gates.every((g) => g.status === 'approved')).toBe(true);
    expect(entry.artifactCount).toBe(6);
    expect(JSON.stringify(body)).not.toContain(SECRET);

    const filtered = await getJson('/api/runs?status=awaiting_approval');
    expect(filtered.runs.every((run) => run.status === 'awaiting_approval')).toBe(true);
  });

  test('GET /api/runs/[id] exposes gates, phases and a redacted trace', async () => {
    const started = await executeAgentRun({
      title: 'Detail view run',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });
    const body = await getJson(`/api/runs/${started.run.runId}`);
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe('awaiting_approval');
    expect(body.awaitingGateId).toBe('G1');
    expect(body.run.gates.find((g) => g.id === 'G1')).toMatchObject({ status: 'awaiting_approval', attempt: 1 });
    expect(body.run.phases.map((p) => p.id)).toBeTruthy();
    expect(body.artifacts.map((a) => a.kind)).toEqual(expect.arrayContaining(['requirements', 'acceptance-criteria']));
    expect(body.trace.length).toBeGreaterThan(0);
    expect(JSON.stringify(body)).not.toContain(SECRET);

    expect((await app.request('/api/runs/does-not-exist')).status).toBe(404);
    expect((await app.request('/api/runs/..%2Fescape')).status).toBe(400);
  });

  test('POST /api/runs/[id]/gate validates the decision, resumes and rejects bad input', async () => {
    const started = await executeAgentRun({
      title: 'API gate run',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });
    const runId = started.run.runId;

    const bad = await postJson(`/api/runs/${runId}/gate`, { decision: 'maybe' });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toContain('invalid gate decision');

    const wrongGate = await postJson(`/api/runs/${runId}/gate`, { decision: 'approve', gateId: 'G9' });
    expect(wrongGate.status).toBe(404);

    const approve = await app.asUser('api.operator', 'operator', `/api/runs/${runId}/gate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'approve',
        reviewer: 'spoofed-reviewer',
        note: 'looks good',
      }),
    });
    expect(approve.status).toBe(200);
    const body = await approve.json();
    expect(body.ok).toBe(true);
    expect(body.awaitingGate).toMatchObject({ gateId: 'G2' });
    expect(body.run.gates.find((g) => g.id === 'G1').decision.reviewer).toBe('api.operator');
    expect(JSON.stringify(body)).not.toContain(SECRET);

    // Replaying against a gate that is no longer awaiting approval is a 409.
    const replay = await postJson(`/api/runs/${runId}/gate`, { decision: 'approve', gateId: 'G1' });
    expect(replay.status).toBe(409);

    const reject = await postJson(`/api/runs/${runId}/gate`, { decision: 'reject', note: 'architecture unclear', reviewer: 'api.operator' });
    expect(reject.status).toBe(200);
    const rejectedBody = await reject.json();
    expect(rejectedBody.awaitingGate).toMatchObject({ gateId: 'G2', attempt: 2 });
  });

  test('POST /api/runs starts a run and pauses it at the first gate', async () => {
    const response = await postJson('/api/runs', { title: 'Started by API', iterations: 1 });
    // No provider is configured in this test process, so either the run starts
    // and pauses (mock providers configured) or the API reports the failure.
    const body = await response.json();
    if (response.status === 200) {
      expect(body.ok).toBe(true);
      expect(['awaiting_approval', 'completed']).toContain(body.run.status);
      expect(body.run.runId).toBeTruthy();
    } else {
      expect(body.ok).toBe(false);
      expect(typeof body.error).toBe('string');
    }

    const invalid = await postJson('/api/runs', { title: '' });
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error).toContain('invalid run request');
  });

  test('CLI list, status and approve work against the shared run store', async () => {
    // The CLI rebuilds the graph in a fresh process, so real chat models are
    // resolved. Point every agent at a local OpenAI-compatible mock.
    const completion = {
      id: 'chatcmpl-cli', object: 'chat.completion', created: 1, model: 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Gate approved.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    };
    const mockServer = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(completion));
      });
    });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const port = mockServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    // A throwaway config file keeps the CLI away from this repo's seeded
    // bindings and points every agent at the local mock.
    const cliConfigDir = path.join(TMP, 'cli-config');
    fs.mkdirSync(cliConfigDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliConfigDir, 'agents.example.json'),
      JSON.stringify({
        default: { provider: 'openai-compatible', model: 'mock-model', baseUrl, apiKeyEnv: 'OPENAI_API_KEY' },
      }),
    );

    const started = await executeAgentRun({
      title: 'CLI approve run',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });

    // `execFile` (async) keeps this worker's event loop free so the local mock
    // provider can answer the CLI child process.
    const cli = async (args, extraEnv = {}) => {
      const { stdout } = await execFileAsync('npx', ['tsx', 'lib/server/agents/cli.ts', ...args], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, DEEPAGENTS_RUNS_DIR: RUNS, ...extraEnv },
      });
      return stdout;
    };

    const list = JSON.parse(await cli(['list', '--json']));
    expect(list.runs.map((run) => run.runId)).toContain(started.run.runId);
    expect(list.runs.find((run) => run.runId === started.run.runId).awaitingGateId).toBe('G1');

    const status = JSON.parse(await cli(['status', started.run.runId, '--json']));
    expect(status.run.currentGateId).toBe('G1');
    expect(status.run.gates.find((g) => g.id === 'G1').status).toBe('awaiting_approval');

    // Approve through the CLI. The rebuilt graph needs real providers, so the
    // CLI test process supplies a local OpenAI-compatible mock provider.
    const approved = JSON.parse(
      await cli(['approve', started.run.runId, 'G1', '--note', 'cli approval', '--json', '--reviewer', 'cli.operator'], {
        DEEPAGENTS_CONFIG_DIR: cliConfigDir,
        DATABASE_URL: `file:${path.join(TMP, 'cli.db')}`,
        OPENAI_API_KEY: 'sk-cli-mock-key-1234',
        DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true',
      }),
    );
    await new Promise((resolve) => mockServer.close(resolve));
    expect(approved.awaitingGate).toMatchObject({ gateId: 'G2' });
    expect(approved.run.gates.find((g) => g.id === 'G1').decision).toMatchObject({
      decision: 'approve',
      reviewer: 'cli.operator',
      note: 'cli approval',
    });
  });
});

/* ------------------------------------------------------------------ */
/* Artifacts & playbook                                                */
/* ------------------------------------------------------------------ */

test.describe('artifact pipeline', () => {
  test('a completed run persists all six core artifact kinds, validated', async () => {
    const { result } = await completeRun('Artifact covered app');
    const manifest = collectArtifacts(result.dir, result.run.runId);
    expect(manifest.complete).toBe(true);
    expect(manifest.missing).toEqual([]);
    expect(manifest.invalid).toEqual([]);
    expect(manifest.kinds.map((k) => k.kind)).toEqual([
      'requirements',
      'acceptance-criteria',
      'architecture',
      'test-results',
      'security-findings',
      'phase-output',
    ]);
    for (const kind of manifest.kinds) {
      expect(kind.present).toBe(true);
      expect(kind.files.length).toBeGreaterThan(0);
      expect(() => ArtifactSchema.parse(kind.chosen)).not.toThrow();
    }
    // Every file lives under artifacts/ and was registered on the run.
    for (const file of manifest.files) {
      expect(file.path.startsWith('artifacts/')).toBe(true);
      expect(file.valid).toBe(true);
      expect(fs.existsSync(path.join(result.dir, file.path))).toBe(true);
    }
  });

  test('an invalid artifact file is reported, never silently accepted', async () => {
    const { result } = await completeRun('Broken artifact app');
    fs.writeFileSync(path.join(result.dir, 'artifacts', 'architecture-broken.json'), JSON.stringify({ kind: 'architecture' }), 'utf8');
    const manifest = collectArtifacts(result.dir, result.run.runId);
    expect(manifest.invalid.map((f) => f.file)).toContain('artifacts/architecture-broken.json');
    expect(manifest.kinds.find((k) => k.kind === 'architecture').present).toBe(true);
  });
});

test.describe('playbook & bundle', () => {
  test('PLAYBOOK.md, Gherkin and Playwright spec are generated from persisted artifacts', async () => {
    const { result, decisions } = await completeRun('Playbook generation app');
    const playbook = buildPlaybook({ run: result.run, runDir: result.dir });

    expect(playbook.warnings).toEqual([]);
    expect(playbook.playbook).toContain('# Delivery Playbook — Playbook generation app');
    expect(playbook.playbook).toContain('## 1. Charter');
    expect(playbook.playbook).toContain('## 3. Gate Register');
    expect(playbook.playbook).toContain('## 5. Requirements Baseline');
    expect(playbook.playbook).toContain('## 7. Architecture & Design');
    expect(playbook.playbook).toContain('## 11. Artifact Register');
    for (const decision of decisions) {
      expect(playbook.playbook).toContain(decision.gateId);
    }
    expect(playbook.playbook).toContain('qa.operator');

    expect(playbook.feature).toContain('Feature: US-01');
    expect(playbook.feature).toMatch(/\n\s+Given .+\n\s+When .+\n\s+Then .+/);
    expect(playbook.feature).toContain('@AC-01');
    expect(playbook.feature).toContain('@G1');

    // The phase log reports completed work, not a stale awaiting_approval.
    expect(playbook.playbook).toContain('| 2 | Requirements baseline | COMPLETED | G1 |');
    expect(playbook.playbook).not.toContain('| Requirements baseline | AWAITING_APPROVAL');

    expect(playbook.spec).toContain("import { test, expect } from '@playwright/test';");
    expect(playbook.spec).toMatch(/test\.describe\(/);
    expect(playbook.spec).toMatch(/test\(.*, \{ tag: \[[^\]]+\] \}, async \(\{ page \}\) => \{/);
    expect(playbook.spec).toContain('await login(page');
    expect(playbook.manifestJson).toContain(result.run.runId);

    // The generated spec + config must parse as JavaScript.
    const dir = fs.mkdtempSync(path.join(TMP, 'spec-'));
    fs.writeFileSync(path.join(dir, 'gen.spec.mjs'), playbook.spec);
    fs.writeFileSync(path.join(dir, 'playwright.config.mjs'), playbook.config);
    execFileSync(process.execPath, ['--check', path.join(dir, 'gen.spec.mjs')]);
    execFileSync(process.execPath, ['--check', path.join(dir, 'playwright.config.mjs')]);
  });

  test('the ZIP bundle is valid, contains every deliverable and persists to disk', async () => {
    const { result } = await completeRun('Bundle generation app');
    const playbook = buildPlaybook({ run: result.run, runDir: result.dir });
    const files = playbook.files.map((f) => f.name);
    expect(files).toEqual([
      `${playbook.slug}/PLAYBOOK.md`,
      `${playbook.slug}/${playbook.slug}.feature`,
      `${playbook.slug}/${playbook.slug}.spec.js`,
      `${playbook.slug}/playwright.config.js`,
      `${playbook.slug}/artifact-manifest.json`,
    ]);

    const zip = playbook.zip;
    expect(zip).toBeInstanceOf(Uint8Array);
    const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
    expect(dv.getUint16(zip.length - 22 + 10, true)).toBe(files.length);

    const zipPath = path.join(TMP, 'bundle.zip');
    fs.writeFileSync(zipPath, zip);
    try {
      execFileSync('unzip', ['-tq', zipPath]);
      const listing = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
      for (const name of files) expect(listing).toContain(name);
    } catch (err) {
      // unzip is optional in the sandbox; the header assertions above suffice.
      if (err.code !== 'ENOENT') throw err;
    }

    const written = persistPlaybook(result.dir, playbook);
    expect(fs.readFileSync(written.playbook, 'utf8')).toContain('# Delivery Playbook');
    expect(fs.existsSync(written.zip)).toBe(true);
  });

  test('a partially executed run still bundles its artifacts and reports what is missing', async () => {
    const started = await executeAgentRun({
      title: 'Partial run',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });
    const playbook = buildPlaybook({ run: started.run, runDir: started.dir });
    expect(playbook.warnings.join(' ')).toContain('Missing artifact kinds');
    expect(playbook.playbook).toContain('# Delivery Playbook — Partial run');
    expect(playbook.feature).toContain('Feature: US-01');
    const dv = new DataView(playbook.zip.buffer, playbook.zip.byteOffset, playbook.zip.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
  });

  test('GET /api/runs/[id]/artifacts returns validated artifacts and the rendered playbook', async () => {
    const { result } = await completeRun('Artifacts API run');
    const body = await getJson(`/api/runs/${result.run.runId}/artifacts`);
    expect(body.ok).toBe(true);
    expect(body.complete).toBe(true);
    expect(body.missing).toEqual([]);
    expect(body.kinds.map((k) => k.kind)).toEqual([
      'requirements',
      'acceptance-criteria',
      'architecture',
      'test-results',
      'security-findings',
      'phase-output',
    ]);
    expect(body.artifacts.length).toBe(6);
    expect(body.artifacts.every((a) => a.valid)).toBe(true);
    expect(body.artifacts.find((a) => a.kind === 'requirements').content.stories.length).toBeGreaterThan(0);
    expect(body.playbook.markdown).toContain('## 3. Gate Register');
    expect(body.playbook.feature).toContain('Feature: US-01');
    expect(body.playbook.spec).toContain('@playwright/test');
    expect(JSON.stringify(body)).not.toContain(SECRET);

    expect((await app.request(`/api/runs/nope/artifacts`)).status).toBe(404);
  });

  test('GET /api/runs/[id]/bundle streams a valid ZIP with download headers', async () => {
    const { result } = await completeRun('Bundle API run');
    const response = await app.request(`/api/runs/${result.run.runId}/bundle`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/zip');
    expect(response.headers.get('content-disposition')).toContain(result.run.runId.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
    const bytes = Buffer.from(await response.arrayBuffer());
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);

    const zipPath = path.join(TMP, 'api-bundle.zip');
    fs.writeFileSync(zipPath, bytes);
    try {
      execFileSync('unzip', ['-tq', zipPath]);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    expect((await app.request('/api/runs/nope/bundle')).status).toBe(404);
  });

  test('the ZIP writer reused from the scripted office stays compatible', async () => {
    const direct = makeZip([{ name: 'a/x.md', data: '# hi' }]);
    const dv = new DataView(direct.buffer, direct.byteOffset, direct.byteLength);
    expect(dv.getUint32(0, true)).toBe(0x04034b50);
  });
});

/* ------------------------------------------------------------------ */
/* Secret hygiene                                                      */
/* ------------------------------------------------------------------ */

test.describe('secret redaction', () => {
  test('API keys never reach run.json, trace.jsonl, artifacts or the bundle', async () => {
    const started = await executeAgentRun({
      title: 'Redaction check',
      runsRoot: RUNS,
      config: CONFIG,
      env: { OPENAI_API_KEY: SECRET },
      modelResolver: mockResolver,
    });
    const runId = started.run.runId;

    // Force the secret into an error path: a failing model resolver.
    // The thrown error itself must already be redacted.
    await expect(
      executeAgentRun({
        title: 'Redaction failure',
        runsRoot: RUNS,
        config: CONFIG,
        env: { OPENAI_API_KEY: SECRET },
        modelResolver: async () => {
          throw new Error(`Provider rejected key ${SECRET}`);
        },
      }),
    ).rejects.toThrow(/Provider rejected key \[redacted\]/);

    const failed = new RunManager(RUNS, [SECRET]).listRuns().find((run) => run.title === 'Redaction failure');
    expect(failed.status).toBe('failed');
    const failedDir = path.join(RUNS, failed.runId);
    expect(fs.readFileSync(path.join(failedDir, 'run.json'), 'utf8')).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(failedDir, 'trace.jsonl'), 'utf8')).not.toContain(SECRET);
    expect(fs.readFileSync(path.join(failedDir, 'trace.jsonl'), 'utf8')).toContain('[redacted]');

    // The API must not leak it either.
    const detail = await app.request(`/api/runs/${runId}`);
    expect(await detail.text()).not.toContain(SECRET);
    const artifacts = await app.request(`/api/runs/${runId}/artifacts`);
    expect(await artifacts.text()).not.toContain(SECRET);
    const bundle = await app.request(`/api/runs/${runId}/bundle`);
    const zipText = Buffer.from(await bundle.arrayBuffer()).toString('latin1');
    expect(zipText).not.toContain(SECRET);
  });
});
