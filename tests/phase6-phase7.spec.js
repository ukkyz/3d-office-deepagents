// Offline verification suite for Phase 6 (Real test execution + security gates)
// and Phase 7 (Auth/RBAC, rate limiting, budgets, cancellation, resilience, observability).
import { test, expect } from '@playwright/test';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { app } from './helpers/next-app.ts';
import {
  createSessionToken,
  hashPassword,
  verifyPassword,
  verifySessionToken,
} from '../lib/server/auth.ts';
import { closeDb } from '../lib/server/db/client.ts';
import { resetRateLimits } from '../lib/server/rate-limit.ts';
import {
  CircuitBreakerRegistry,
  ResilientChatModel,
  globalCircuitBreakers,
  resetCircuitBreakers,
} from '../lib/server/llm/resilience.ts';
import {
  createLangSmithCallbacks,
  formatStructuredLog,
  langsmithStatus,
} from '../lib/server/observability.ts';
import {
  DockerTestRunner,
  LocalTestRunner,
  hasInFlightTestRun,
  sanitizedChildEnv,
  startRunTests,
} from '../lib/server/agents/test-runner.ts';
import { createRunTestsTool } from '../lib/server/agents/tools.ts';
import { QA_AGENT_IDS, createOfficeAgentGraph, toolsForOfficeAgent } from '../lib/server/agents/graph.ts';
import { AGENTS } from '../lib/server/org.ts';
import { executeAgentRun, resetRunSessions, resumeRun } from '../lib/server/agents/runner.ts';
import { RunManager } from '../lib/server/agents/runs.ts';
import { SecurityFindingsArtifactSchema } from '../lib/server/agents/schemas.ts';
import { buildSecurityArtifact, scanSecuritySignals } from '../lib/server/agents/security.ts';

const execFileAsync = promisify(execFile);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'p67-'));
const RUNS = path.join(TMP, 'runs');
fs.mkdirSync(RUNS, { recursive: true });

class MockChatModel extends BaseChatModel {
  constructor(opts = {}) {
    super({});
    this._reply = opts.reply ?? 'ok';
    this._failMsg = opts.failMsg ?? null;
    this._usage = opts.usage ?? { input_tokens: 120, output_tokens: 80, total_tokens: 200 };
    this._delayMs = opts.delayMs ?? 0;
  }

  _llmType() {
    return 'mock-p67';
  }

  bindTools() {
    return this;
  }

  withStructuredOutput() {
    return this;
  }

  async _generate() {
    if (this._delayMs > 0) {
      await new Promise((r) => setTimeout(r, this._delayMs));
    }
    if (this._failMsg) {
      throw new Error(this._failMsg);
    }
    return {
      generations: [
        {
          text: this._reply,
          message: new AIMessage({
            content: this._reply,
            usage_metadata: this._usage,
          }),
        },
      ],
    };
  }
}

const BASE_CONFIG = {
  default: { provider: 'openai', model: 'gpt-4o-mini', apiKeyEnv: 'OPENAI_API_KEY' },
};

let savedEnv;
test.beforeAll(() => {
  savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    DEEPAGENTS_RUNS_DIR: process.env.DEEPAGENTS_RUNS_DIR,
    DEEPAGENTS_CONFIG_DIR: process.env.DEEPAGENTS_CONFIG_DIR,
    DEEPAGENTS_SESSION_SECRET: process.env.DEEPAGENTS_SESSION_SECRET,
    DEEPAGENTS_ADMIN_USER: process.env.DEEPAGENTS_ADMIN_USER,
    DEEPAGENTS_ADMIN_PASSWORD_HASH: process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH,
    DEEPAGENTS_VIEWER_USER: process.env.DEEPAGENTS_VIEWER_USER,
    DEEPAGENTS_VIEWER_PASSWORD_HASH: process.env.DEEPAGENTS_VIEWER_PASSWORD_HASH,
  };
  process.env.DATABASE_URL = `file:${path.join(TMP, 'p67.db')}`;
  process.env.DEEPAGENTS_RUNS_DIR = RUNS;
  process.env.DEEPAGENTS_CONFIG_DIR = path.join(process.cwd(), 'config');
  process.env.DEEPAGENTS_SESSION_SECRET = 'p67-session-secret-0123456789abcdef';
  process.env.DEEPAGENTS_ADMIN_USER = 'admin.op';
  process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH = hashPassword('super-admin-pass');
  process.env.DEEPAGENTS_VIEWER_USER = 'auditor.view';
  process.env.DEEPAGENTS_VIEWER_PASSWORD_HASH = hashPassword('viewer-pass');
});

test.afterEach(() => {
  resetRunSessions();
  resetRateLimits();
  resetCircuitBreakers();
});

test.afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv || {})) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await closeDb();
});

/* ================================================================== */
/* Phase 6: TestRunner, TDD RED->GREEN, Security Gates, API & CLI     */
/* ================================================================== */

test.describe('Phase 6: test execution substrate & security gates', () => {
  test('LocalTestRunner is opt-in, checks URL allowlist, kills process tree on timeout, and redacts secrets', async () => {
    const runDir = path.join(TMP, 'local-runner-dir');
    fs.mkdirSync(path.join(runDir, 'playbook'), { recursive: true });
    const specRel = 'playbook/app.spec.js';
    fs.writeFileSync(path.join(runDir, specRel), '// spec\n', 'utf8');

    const disabledRunner = new LocalTestRunner({ enabled: false });
    const disabledRes = await disabledRunner.run({
      runId: 'r-disabled',
      runDir,
      specPath: specRel,
      targetUrl: 'http://127.0.0.1:3000',
    });
    expect(disabledRes.executed).toBe(false);
    expect(disabledRes.status).toBe('unavailable');

    const disallowedUrl = new LocalTestRunner({
      enabled: true,
      allowedUrls: ['http://127.0.0.1:3000'],
    });
    const urlRes = await disallowedUrl.run({
      runId: 'r-bad-url',
      runDir,
      specPath: specRel,
      targetUrl: 'https://evil.example.com',
    });
    expect(urlRes.executed).toBe(false);
    expect(urlRes.error).toContain('DEEPAGENTS_TEST_ALLOWED_URLS');

    // Verify child env strips secret keys
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevLs = process.env.LANGSMITH_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-must-not-pass';
    process.env.LANGSMITH_API_KEY = 'lsv2-must-not-pass';
    const childEnv = sanitizedChildEnv('http://127.0.0.1:3000', {
      PLAYWRIGHT_BROWSERS_PATH: '/tmp/pw',
    });
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevLs === undefined) delete process.env.LANGSMITH_API_KEY;
    else process.env.LANGSMITH_API_KEY = prevLs;
    expect(childEnv.OPENAI_API_KEY).toBeUndefined();
    expect(childEnv.LANGSMITH_API_KEY).toBeUndefined();
    expect(childEnv.BASE_URL).toBe('http://127.0.0.1:3000');
    expect(childEnv.PLAYWRIGHT_BROWSERS_PATH).toBe('/tmp/pw');

    // Stub executable that emits Playwright JSON + secret material and verifies redaction + output cap
    const secret = 'sk-stub-leak-991122';
    const stubOk = new LocalTestRunner({
      enabled: true,
      allowedUrls: ['http://127.0.0.1:3000'],
      command: process.execPath,
      buildArgs: () => [
        '-e',
        `console.log(JSON.stringify({ suites: [{ specs: [{ title: '@G3.1 AC-1 works', tests: [{ results: [{ status: 'passed', duration: 15 }] }] }] }] })); console.error('leaked ' + ${JSON.stringify(secret)});`,
      ],
    });
    const okRes = await stubOk.run({
      runId: 'r-ok',
      runDir,
      specPath: specRel,
      targetUrl: 'http://127.0.0.1:3000',
      phase: 'GREEN',
      secrets: [secret],
    });
    expect(okRes.executed).toBe(true);
    expect(okRes.ok).toBe(true);
    expect(okRes.passed).toBe(1);
    expect(okRes.stderr).not.toContain(secret);
    expect(okRes.stderr).toContain('[redacted]');

    // Timeout kills process tree (spawned grandchild is terminated cleanly)
    const pidFile = path.join(TMP, 'grandchild.pid');
    const timeoutRunner = new LocalTestRunner({
      enabled: true,
      allowedUrls: ['http://127.0.0.1:3000'],
      command: process.execPath,
      timeoutMs: 120,
      buildArgs: () => [
        '-e',
        `const { spawn } = require('node:child_process'); const fs = require('node:fs'); const c = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 30000)']); fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(()=>{}, 30000);`,
      ],
    });
    const toRes = await timeoutRunner.run({
      runId: 'r-timeout',
      runDir,
      specPath: specRel,
      targetUrl: 'http://127.0.0.1:3000',
      timeoutMs: 120,
    });
    expect(toRes.status).toBe('timed_out');
    expect(toRes.executed).toBe(false);
    // Give OS a brief tick to reap the process group
    await new Promise((r) => setTimeout(r, 80));
    if (fs.existsSync(pidFile)) {
      const gpid = Number(fs.readFileSync(pidFile, 'utf8'));
      let alive = true;
      try {
        process.kill(gpid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  });

  test('DockerTestRunner reports actionable error when docker binary is absent and enforces isolation flags', async () => {
    const runDir = path.join(TMP, 'docker-runner-dir');
    fs.mkdirSync(path.join(runDir, 'playbook'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'playbook/app.spec.js'), '// spec\n', 'utf8');

    const mockDocker = path.join(TMP, 'mock-docker.js');
    fs.writeFileSync(
      mockDocker,
      `#!${process.execPath}\nconsole.error(JSON.stringify(process.argv.slice(2)));\nconsole.log(JSON.stringify({ suites: [{ specs: [{ title: '@G3.1 docker ok', tests: [{ results: [{ status: 'passed', duration: 8 }] }] }] }] }));\n`,
      { mode: 0o755 },
    );

    const isolatedDocker = new DockerTestRunner({ dockerBinary: mockDocker });
    const okRes = await isolatedDocker.run({
      runId: 'r-docker-ok',
      runDir,
      specPath: 'playbook/app.spec.js',
      targetUrl: 'http://127.0.0.1:3000',
      grep: '@G3.1',
    });
    expect(okRes.executed).toBe(true);
    expect(okRes.ok).toBe(true);
    const args = JSON.parse(okRes.stderr.trim());
    expect(args).toContain('--network');
    expect(args).toContain('none');
    expect(args).toContain('--read-only');
    expect(args.some((a) => a.includes(`${path.resolve(runDir)}:/work:ro`))).toBe(true);
    expect(args).toContain('mcr.microsoft.com/playwright:v1.58.0-noble');

    const missingDocker = new DockerTestRunner({
      dockerBinary: path.join(TMP, 'definitely-missing-docker-bin'),
    });
    const res = await missingDocker.run({
      runId: 'r-no-docker',
      runDir,
      specPath: 'playbook/app.spec.js',
      targetUrl: 'http://127.0.0.1:3000',
    });
    expect(res.executed).toBe(false);
    expect(res.status).toBe('unavailable');
    expect(res.error.toLowerCase()).toContain('docker binary not found');
  });

  test('run_tests tool is bound exclusively to QA agents and writes zero artifacts directly', async () => {
    const runDir = path.join(TMP, 'qa-binding-dir');
    fs.mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'playbook'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'playbook/app.spec.js'), '// spec\n', 'utf8');

    const graph = await createOfficeAgentGraph({
      runDir,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-qa-bind' },
      modelResolver: async () => new MockChatModel(),
    });
    expect(graph.qaToolAgentIds.sort()).toEqual(['fajar', 'qori', 'tari']);

    const tool = createRunTestsTool({
      runId: 'r-tool',
      runDir,
      runner: {
        kind: 'local',
        async run() {
          return {
            ok: true,
            executed: true,
            kind: 'local',
            status: 'passed',
            total: 1,
            passed: 1,
            failed: 0,
            durationMs: 12,
            cases: [{ testId: 'AC-1', criterionId: 'AC-1', title: 'AC-1', phase: 'GREEN', passed: true, durationMs: 12 }],
            stdout: 'ok',
            stderr: '',
          };
        },
      },
    });

    for (const agent of AGENTS) {
      const bound = toolsForOfficeAgent(agent.id, [], tool).map((t) => t.name);
      if (QA_AGENT_IDS.has(agent.id)) expect(bound).toContain('run_tests');
      else expect(bound).not.toContain('run_tests');
    }
    expect([...QA_AGENT_IDS].sort()).toEqual(['fajar', 'qori', 'tari']);

    const out = JSON.parse(await tool.invoke({ specPaths: ['playbook/app.spec.js'], grep: '@G3.1' }));
    expect(out.executed).toBe(true);
    expect(out.kind).toBe('local');
    expect(out.provenance).toBe('real');
    // Must not write directly to artifacts/
    expect(fs.readdirSync(path.join(runDir, 'artifacts'))).toEqual([]);
  });

  test('iteration phase verifies RED -> GREEN and sets tddVerified: false if green first', async () => {
    const redThenGreen = {
      kind: 'local',
      async run(input) {
        if (input.phase === 'RED') {
          return {
            ok: false,
            executed: true,
            kind: 'local',
            status: 'failed',
            total: 1,
            passed: 0,
            failed: 1,
            durationMs: 10,
            cases: [{ testId: 'AC-1', criterionId: 'AC-1', title: 'AC-1', phase: 'RED', passed: false, durationMs: 10, message: 'expected fail' }],
            stdout: '',
            stderr: '',
          };
        }
        return {
          ok: true,
          executed: true,
          kind: 'local',
          status: 'passed',
          total: 1,
          passed: 1,
          failed: 0,
          durationMs: 15,
          cases: [{ testId: 'AC-1', criterionId: 'AC-1', title: 'AC-1', phase: 'GREEN', passed: true, durationMs: 15 }],
          stdout: '',
          stderr: '',
        };
      },
    };

    const verifiedRun = await executeAgentRun({
      title: 'TDD Verified Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-tdd' },
      modelResolver: async () => new MockChatModel(),
      autoApprove: true,
      testRunner: redThenGreen,
    });
    const trPath = path.join(verifiedRun.dir, 'artifacts', 'test-results-1.json');
    const tr = JSON.parse(fs.readFileSync(trPath, 'utf8'));
    expect(tr.tddVerified).toBe(true);
    expect(tr.executed).toBe(true);
    expect(tr.cases.some((c) => c.phase === 'RED' && !c.passed)).toBe(true);
    expect(tr.cases.some((c) => c.phase === 'GREEN' && c.passed)).toBe(true);

    // Green-first runner (RED passes unexpectedly) -> tddVerified: false
    const greenFirst = {
      kind: 'local',
      async run(input) {
        return {
          ok: true,
          executed: true,
          kind: 'local',
          status: 'passed',
          total: 1,
          passed: 1,
          failed: 0,
          durationMs: 9,
          cases: [{ testId: 'AC-1', criterionId: 'AC-1', title: 'AC-1', phase: input.phase, passed: true, durationMs: 9 }],
          stdout: '',
          stderr: '',
        };
      },
    };

    const unverifiedRun = await executeAgentRun({
      title: 'Green First Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-tdd' },
      modelResolver: async () => new MockChatModel(),
      autoApprove: true,
      testRunner: greenFirst,
    });
    const tr2 = JSON.parse(
      fs.readFileSync(path.join(unverifiedRun.dir, 'artifacts', 'test-results-1.json'), 'utf8'),
    );
    expect(tr2.tddVerified).toBe(false);
    expect(tr2.note).toContain('RED');
    const trace2 = new RunManager(RUNS).readTrace(unverifiedRun.run.runId, 200);
    expect(trace2.some((e) => e.event === 'tdd_check' && e.tddVerified === false)).toBe(true);
  });

  test('critical/high unresolved security findings block G3.n/G4 approval in schema, runner, and API', async () => {
    expect(() =>
      SecurityFindingsArtifactSchema.parse({
        kind: 'security-findings',
        runId: 'r1',
        findings: [
          {
            id: 'SEC-01',
            severity: 'critical',
            origin: 'signal',
            title: 'Hardcoded secret',
            description: 'secret',
            mitigation: 'Move to vault',
            resolved: false,
          },
        ],
        approved: true,
      }),
    ).toThrow(/critical|high/i);

    const runDir = path.join(TMP, 'sec-scan-dir');
    fs.mkdirSync(path.join(runDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'src', 'bad.js'), 'const apiKey = "sk-1234567890abcdef123456";\n');
    const signals = scanSecuritySignals({ runDir });
    expect(signals.some((s) => s.origin === 'signal' && s.severity === 'critical')).toBe(true);
    const secArtifact = buildSecurityArtifact({ runId: 'r1', runDir });
    expect(secArtifact.approved).toBe(false);

    // Pause a real run at G3.1, inject an open critical finding, and verify API returns 409 SECURITY_BLOCKED
    const started = await executeAgentRun({
      title: 'Security Gate Block Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-sec' },
      modelResolver: async () => new MockChatModel(),
    });
    await resumeRun({
      runId: started.run.runId,
      decision: 'approve',
      reviewer: 'op',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-sec' },
      modelResolver: async () => new MockChatModel(),
    });
    const atG3 = await resumeRun({
      runId: started.run.runId,
      decision: 'approve',
      reviewer: 'op',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-sec' },
      modelResolver: async () => new MockChatModel(),
    });
    expect(atG3.awaitingGate.gateId).toBe('G3.1');

    // Write an open critical security-findings artifact
    fs.writeFileSync(
      path.join(atG3.dir, 'artifacts', 'security-findings.json'),
      JSON.stringify({
        kind: 'security-findings',
        runId: atG3.run.runId,
        findings: [
          {
            id: 'SEC-CRIT',
            severity: 'critical',
            origin: 'signal',
            title: 'Unresolved critical flaw',
            description: 'Must block G3.1',
            mitigation: 'Fix critical flaw',
            resolved: false,
          },
        ],
        approved: false,
      }),
    );

    const gateRes = await app.request(`/api/runs/${atG3.run.runId}/gate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', gateId: 'G3.1' }),
    });
    expect(gateRes.status).toBe(409);
    const gateBody = await gateRes.json();
    expect(gateBody.code).toBe('SECURITY_BLOCKED');
    expect(gateBody.blockers.length).toBeGreaterThan(0);
  });

  test('tests API returns 202, 409 on conflict, and CLI tests command outputs JSON', async () => {
    const started = await executeAgentRun({
      title: 'Tests API & CLI Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-tests-api' },
      modelResolver: async () => new MockChatModel(),
    });

    // Direct in-flight conflict check with a slow fake runner
    const slow = startRunTests({
      runId: started.run.runId,
      runsRoot: RUNS,
      runner: {
        kind: 'local',
        async run() {
          await new Promise((r) => setTimeout(r, 150));
          return {
            ok: true,
            executed: true,
            kind: 'local',
            status: 'passed',
            total: 1,
            passed: 1,
            failed: 0,
            durationMs: 150,
            cases: [],
            stdout: '',
            stderr: '',
          };
        },
      },
    });
    expect(hasInFlightTestRun(started.run.runId)).toBe(true);

    // HTTP POST while in flight -> 409
    const conflict = await app.request(`/api/runs/${started.run.runId}/tests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grep: '@G3.1' }),
    });
    expect(conflict.status).toBe(409);
    await slow.done;

    // HTTP POST after completion -> 202 with testRunId, then GET
    const trigger = await app.request(`/api/runs/${started.run.runId}/tests`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grep: '@G3.1' }),
    });
    expect(trigger.status).toBe(202);
    const triggerBody = await trigger.json();
    expect(triggerBody.testRunId).toBeTruthy();

    // Wait briefly for background test record completion
    await new Promise((r) => setTimeout(r, 120));
    const listRes = await app.request(`/api/runs/${started.run.runId}/tests`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.testRuns.length).toBeGreaterThanOrEqual(2);

    const oneRes = await app.request(`/api/runs/${started.run.runId}/tests/${triggerBody.testRunId}`);
    expect(oneRes.status).toBe(200);
    expect((await oneRes.json()).record.testRunId).toBe(triggerBody.testRunId);

    // CLI `tests <runId> --grep @G3.1 --json` using async execFile
    const cliFile = path.join(process.cwd(), 'lib/server/agents/cli.ts');
    const { stdout } = await execFileAsync(
      'npx',
      ['tsx', cliFile, 'tests', started.run.runId, '--grep', '@G3.1', '--json'],
      { env: { ...process.env, DEEPAGENTS_RUNS_DIR: RUNS } },
    );
    const parsedCli = JSON.parse(stdout);
    expect(parsedCli.runId).toBe(started.run.runId);
    expect(parsedCli.grep).toBe('@G3.1');
    expect(parsedCli.status).toBe('unavailable'); // local runner off by default
  });
});

/* ================================================================== */
/* Phase 7: Auth, RBAC, Rate Limit, Budget, Cancel, Resilience, Health*/
/* ================================================================== */

test.describe('Phase 7: hardening & production controls', () => {
  test('password hashing, signed tokens, login/session/logout, RBAC 401/403, and demo public reads', async () => {
    const h = hashPassword('secret-123');
    expect(verifyPassword('secret-123', h)).toBe(true);
    expect(verifyPassword('wrong-pass', h)).toBe(false);

    const token = createSessionToken({ user: 'alice', role: 'operator' }, { ttlSec: 60 });
    expect(verifySessionToken(token)).toMatchObject({ user: 'alice', role: 'operator' });
    const expired = createSessionToken(
      { user: 'alice', role: 'operator' },
      { ttlSec: 1, nowMs: Date.now() - 10_000 },
    );
    expect(verifySessionToken(expired)).toBeNull();

    // Public demo & health routes remain readable without auth
    for (const pubPath of ['/api/health', '/api/office', '/api/workflow', '/api/config']) {
      const res = await app.withoutAuth(pubPath);
      expect(res.status, pubPath).toBe(200);
    }

    // Protected routes reject unauthenticated calls with 401
    for (const [method, privPath] of [
      ['GET', '/api/runs'],
      ['POST', '/api/runs'],
      ['GET', '/api/agents'],
      ['GET', '/api/context?agentId=aria'],
      ['GET', '/api/traces'],
      ['DELETE', '/api/traces'],
      ['GET', '/api/config/export'],
      ['PUT', '/api/config'],
      ['POST', '/api/config/test'],
      ['POST', '/api/office/reset'],
      ['POST', '/api/runs/some-id/cancel'],
      ['GET', '/api/runs/some-id/tests'],
      ['POST', '/api/runs/some-id/tests'],
    ]) {
      const res = await app.withoutAuth(privPath, { method });
      expect(res.status, `${method} ${privPath}`).toBe(401);
    }

    // Viewer can read, cannot mutate (403)
    expect((await app.asUser('auditor.view', 'viewer', '/api/runs')).status).toBe(200);
    expect((await app.asUser('auditor.view', 'viewer', '/api/agents')).status).toBe(200);
    expect((await app.asUser('auditor.view', 'viewer', '/api/traces')).status).toBe(200);

    for (const [method, mutPath, body] of [
      ['POST', '/api/runs', { title: 'Blocked viewer run' }],
      ['PUT', '/api/config', {}],
      ['POST', '/api/config/test', { agentId: 'aria' }],
      ['DELETE', '/api/traces', undefined],
      ['POST', '/api/office/reset', undefined],
      ['POST', '/api/runs/any-id/cancel', {}],
      ['POST', '/api/runs/any-id/tests', {}],
    ]) {
      const res = await app.asUser('auditor.view', 'viewer', mutPath, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      expect(res.status, `viewer ${method} ${mutPath}`).toBe(403);
    }

    // Real /api/auth/login -> cookie -> /api/auth/session -> /api/auth/logout
    const badLogin = await app.withoutAuth('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin.op', password: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);

    const goodLogin = await app.withoutAuth('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin.op', password: 'super-admin-pass' }),
    });
    expect(goodLogin.status).toBe(200);
    const setCookie = goodLogin.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('da_session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const cookieHeader = setCookie.split(';')[0];
    const sessRes = await app.withoutAuth('/api/auth/session', {
      headers: { cookie: cookieHeader },
    });
    const sessBody = await sessRes.json();
    expect(sessBody.authenticated).toBe(true);
    expect(sessBody.session).toMatchObject({ user: 'admin.op', role: 'operator' });

    const outRes = await app.withoutAuth('/api/auth/logout', { method: 'POST' });
    expect(outRes.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  test('rate limiting returns 429 with Retry-After on mutating routes', async () => {
    const prev = process.env.DEEPAGENTS_RATE_LIMIT_PER_MIN;
    process.env.DEEPAGENTS_RATE_LIMIT_PER_MIN = '2';
    resetRateLimits();
    try {
      const r1 = await app.request('/api/office/reset', { method: 'POST' });
      const r2 = await app.request('/api/office/reset', { method: 'POST' });
      const r3 = await app.request('/api/office/reset', { method: 'POST' });
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(Number(r3.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      if (prev === undefined) delete process.env.DEEPAGENTS_RATE_LIMIT_PER_MIN;
      else process.env.DEEPAGENTS_RATE_LIMIT_PER_MIN = prev;
      resetRateLimits();
    }
  });

  test('per-run budget exhaustion and phase timeout cleanly fail the run and persist usage', async () => {
    let caught = null;
    try {
      await executeAgentRun({
        title: 'Budget Exhausted Run',
        runsRoot: RUNS,
        config: BASE_CONFIG,
        env: { OPENAI_API_KEY: 'sk-budget' },
        modelResolver: async () => new MockChatModel(),
        autoApprove: true,
        budget: { maxModelCalls: 1 },
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeTruthy();
    expect(caught.run.status).toBe('failed');
    expect(caught.run.error).toContain('Model call budget exhausted');
    expect(caught.run.usage.modelCalls).toBeGreaterThanOrEqual(1);

    const trace = new RunManager(RUNS).readTrace(caught.run.runId, 200);
    expect(trace.some((e) => e.event === 'budget_exhausted')).toBe(true);

    // Phase wall-clock timeout
    let timedOutErr = null;
    try {
      await executeAgentRun({
        title: 'Phase Timeout Run',
        runsRoot: RUNS,
        config: BASE_CONFIG,
        env: { OPENAI_API_KEY: 'sk-to' },
        modelResolver: async () => new MockChatModel({ delayMs: 250 }),
        phaseTimeoutMs: 40,
      });
    } catch (err) {
      timedOutErr = err;
    }
    expect(timedOutErr).toBeTruthy();
    expect(timedOutErr.run.status).toBe('failed');
    expect(timedOutErr.run.error).toContain('timed out');
  });

  test('POST /api/runs/[id]/cancel stops paused/active run and leaves run.json truthful', async () => {
    const started = await executeAgentRun({
      title: 'Cancellable Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-cancel' },
      modelResolver: async () => new MockChatModel(),
    });
    expect(started.run.status).toBe('awaiting_approval');

    const res = await app.asUser('lead.operator', 'operator', `/api/runs/${started.run.runId}/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Stopped by QA lead' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.run.status).toBe('failed');
    expect(body.run.cancelledBy).toBe('lead.operator');
    expect(body.run.cancelledAt).toBeTruthy();
    expect(body.run.currentGateId).toBeNull();
    expect(body.run.gates.find((g) => g.id === 'G1').status).toBe('rejected');
  });

  test('model resilience retries, switches to fallback, records trace, and surfaces circuit breaker in /api/health', async () => {
    const breakers = new CircuitBreakerRegistry({ failureThreshold: 2, cooldownMs: 60_000 });
    const switches = [];
    const secret = 'sk-resil-leak-4455';

    const resilient = new ResilientChatModel({
      agentId: 'aria',
      primaryLabel: 'openai/gpt-primary',
      primaryProvider: 'openai',
      primaryKey: 'openai:primary',
      primary: new MockChatModel({ failMsg: `429 failed with ${secret}\nstack line 2` }),
      fallbackLabel: 'anthropic/claude-fallback',
      fallbackProvider: 'anthropic',
      fallbackKey: 'anthropic:fallback',
      fallback: new MockChatModel({ reply: 'recovered via fallback' }),
      maxRetries: 1,
      baseDelayMs: 5,
      secrets: [secret],
      circuitBreakers: breakers,
      onFallbackSwitch: (ev) => switches.push(ev),
    });

    const out = await resilient.invoke('hello');
    expect(out.content).toBe('recovered via fallback');
    expect(switches).toHaveLength(1);
    expect(switches[0].from).toBe('openai/gpt-primary');
    expect(switches[0].to).toBe('anthropic/claude-fallback');
    expect(switches[0].reason).not.toContain(secret);
    expect(switches[0].reason).not.toContain('stack line 2');

    // Circuit breaker for primary is now OPEN (2 failures = threshold 2)
    const snap = breakers.snapshot();
    expect(snap.find((s) => s.providerKey === 'openai:primary')?.state).toBe('open');

    // Global breaker surfaced in /api/health without leaking secrets
    globalCircuitBreakers.recordFailure('openai:health-test', 'openai', 'rate limited');
    globalCircuitBreakers.recordFailure('openai:health-test', 'openai', 'rate limited');
    globalCircuitBreakers.recordFailure('openai:health-test', 'openai', 'rate limited');

    const healthRes = await app.withoutAuth('/api/health');
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.ok).toBe(true);
    expect(health.runStore.writable).toBe(true);
    expect(health.circuitBreakers.some((c) => c.providerKey === 'openai:health-test' && c.state === 'open')).toBe(true);
    expect(health.langsmith.enabled).toBe(false);
  });

  test('LangSmith tracing is off by default and never leaks LANGSMITH_API_KEY when enabled', async () => {
    expect(langsmithStatus({})).toEqual({ enabled: false, configured: false, project: null });
    expect(createLangSmithCallbacks({})).toEqual([]);

    const lsKey = 'lsv2_pt_test_secret_99887766';
    const enabledEnv = {
      LANGSMITH_TRACING: 'true',
      LANGSMITH_API_KEY: lsKey,
      LANGSMITH_PROJECT: 'office-prod',
    };
    expect(langsmithStatus(enabledEnv)).toEqual({
      enabled: true,
      configured: true,
      project: 'office-prod',
    });
    const cbs = createLangSmithCallbacks(enabledEnv, { runId: 'run-ls' });
    expect(cbs).toHaveLength(1);

    const logLine = formatStructuredLog('info', 'run_started', { runId: 'r1', leak: lsKey }, [lsKey]);
    expect(logLine).not.toContain(lsKey);
    expect(logLine).toContain('[redacted]');

    // Run with LANGSMITH_TRACING=true in env: key must not appear in run.json or trace.jsonl
    const res = await executeAgentRun({
      title: 'LangSmith Redaction Run',
      runsRoot: RUNS,
      config: BASE_CONFIG,
      env: { OPENAI_API_KEY: 'sk-ls-run', ...enabledEnv },
      modelResolver: async () => new MockChatModel(),
      dryRun: true,
    });
    const runJson = fs.readFileSync(path.join(res.dir, 'run.json'), 'utf8');
    const traceJsonl = fs.readFileSync(path.join(res.dir, 'trace.jsonl'), 'utf8');
    expect(runJson).not.toContain(lsKey);
    expect(traceJsonl).not.toContain(lsKey);
  });
});
