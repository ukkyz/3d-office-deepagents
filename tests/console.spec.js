// Server-side tests for the Next.js console APIs: office editor, context
// envelope, workflow diagram data and AI API tracing.
import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from './helpers/next-app.ts';
import { closeDb } from '../lib/server/db/client.ts';

const DIR = mkdtempSync(join(tmpdir(), 'console-'));

const JSON_HEADERS = { 'content-type': 'application/json' };
const getJson = async (path) => (await app.request(path)).json();
const send = (path, method, body) =>
  app.request(path, { method, headers: JSON_HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });

const SECRET = 'console-secret-key-998877';
let savedEnv = null;

// Playwright loads every spec module in one worker before running tests, so
// db.spec.js's module-level DEEPAGENTS_CONFIG_DIR can leak in. Pin this file's
// environment at run time and restore it for the files that follow.
test.beforeAll(() => {
  savedEnv = {
    DATABASE_URL: process.env.DATABASE_URL,
    DEEPAGENTS_CONFIG_DIR: process.env.DEEPAGENTS_CONFIG_DIR,
  };
  process.env.DATABASE_URL = `file:${join(DIR, 'test.db')}`;
  process.env.DEEPAGENTS_CONFIG_DIR = join(process.cwd(), 'config');
  process.env.MOCK_API_KEY = SECRET;
});
test.afterAll(async () => {
  delete process.env.MOCK_API_KEY;
  for (const [key, value] of Object.entries(savedEnv || {})) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await closeDb();
});

test.describe('office editor', () => {
  test('GET returns the default layout with every zone and agent', async () => {
    const body = await getJson('/api/office');
    expect(body.ok).toBe(true);
    expect(body.source).toBe('default');
    expect(Object.keys(body.config.zones)).toHaveLength(9);
    expect(Object.keys(body.config.agents)).toHaveLength(20);
    expect(body.config.agents.aria).toMatchObject({ role: 'Chief Orchestrator', zone: 'exec', boss: null });
  });

  test('PUT persists edits and POST /reset restores defaults', async () => {
    const { config } = await getJson('/api/office');
    config.zones.exec.name = 'Executive Suite Edited';
    config.zones.exec.color = 0x123456;
    config.agents.aria.role = 'Chief Orchestrator Edited';

    const put = await send('/api/office', 'PUT', { config });
    expect(put.status).toBe(200);
    const after = await getJson('/api/office');
    expect(after.source).toBe('db');
    expect(after.config.zones.exec).toMatchObject({ name: 'Executive Suite Edited', color: 0x123456 });
    expect(after.config.agents.aria.role).toBe('Chief Orchestrator Edited');

    // The server-side org views follow the edit, not just the 3D client.
    const context = await getJson('/api/context?agentId=aria');
    expect(context.context.agent.role).toBe('Chief Orchestrator Edited');
    const agents = await getJson('/api/agents');
    expect(agents.agents.find((a) => a.id === 'aria').role).toBe('Chief Orchestrator Edited');

    const reset = await send('/api/office/reset', 'POST');
    expect(reset.status).toBe(200);
    const restored = await getJson('/api/office');
    expect(restored.source).toBe('default');
    expect(restored.config.zones.exec.name).toBe('Executive Suite');
  });

  test('PUT rejects a partial or invalid configuration', async () => {
    const response = await send('/api/office', 'PUT', { config: { zones: {}, agents: {} } });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error).toContain('missing zones');
  });
});

test.describe('context and workflow', () => {
  test('context shows the resolved envelope without key material', async () => {
    const body = await getJson('/api/context?agentId=aria');
    expect(body.ok).toBe(true);
    const context = body.context;
    expect(context.agent).toMatchObject({ id: 'aria', name: 'Aria', tier: 0 });
    expect(context.systemPrompt).toContain('You are Aria, Chief Orchestrator');
    expect(context.binding).toMatchObject({ provider: 'anthropic', source: 'agent' });
    const authValues = Object.entries(context.request.headers)
      .filter(([name]) => /authorization|api-key/i.test(name))
      .map(([, value]) => value);
    expect(authValues.length).toBeGreaterThan(0);
    for (const value of authValues) expect(['[redacted]', '[missing key]']).toContain(value);
    expect(JSON.stringify(context)).not.toContain(SECRET);
  });

  test('an unknown agent is a 404', async () => {
    const response = await app.request('/api/context?agentId=nobody');
    expect(response.status).toBe(404);
  });

  test('workflow exposes delivery phases, gates and the roadmap', async () => {
    const body = await getJson('/api/workflow');
    expect(body.ok).toBe(true);
    expect(body.delivery.phases.map((p) => p.id)).toEqual([
      'intake', 'requirements', 'design', 'iteration', 'release', 'operate',
    ]);
    expect(body.delivery.gates.map((g) => g.id)).toEqual(['G1', 'G2', 'G3.n', 'G4']);
    expect(body.roadmap).toHaveLength(8);
    expect(body.roadmap[0].label).toContain('Phase 0');
  });
});

test.describe('AI API tracing', () => {
  test('a probe records headers, body, response and token usage without the key', async () => {
    const completion = {
      id: 'chatcmpl-mock', object: 'chat.completion', created: 1, model: 'mock-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'pong',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    };
    const server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(completion));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const prevAllow = process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS;
    process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS = 'true';
    try {
      const probe = await send('/api/config/test', 'POST', {
        agentId: 'joko',
        binding: {
          provider: 'openai-compatible',
          model: 'mock-model',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          apiKeyEnv: 'MOCK_API_KEY',
        },
      });
      expect(probe.status).toBe(200);
    } finally {
      if (prevAllow === undefined) delete process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS;
      else process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS = prevAllow;
      await new Promise((resolve) => server.close(resolve));
    }

    const list = await getJson('/api/traces');
    expect(list.count).toBe(1);
    const trace = list.traces[0];
    expect(trace).toMatchObject({
      agentId: 'joko', provider: 'openai-compatible', model: 'mock-model', ok: true,
      status: 200, promptTokens: 5, completionTokens: 2, totalTokens: 7,
    });
    expect(trace.requestHeaders.authorization).toBe('Bearer [redacted]');
    expect(trace.requestBody.messages[0].content).toContain('ping');
    expect(trace.requestBody.tools[0].function.name).toBe('ping');
    expect(trace.responseBody.toolCalls[0]).toMatchObject({ name: 'ping' });
    expect(JSON.stringify(list)).not.toContain(SECRET);

    const single = await getJson(`/api/traces/${trace.id}`);
    expect(single.trace.id).toBe(trace.id);
    expect((await getJson('/api/traces/999999')).ok).toBe(false);

    const cleared = await send('/api/traces', 'DELETE');
    expect(cleared.status).toBe(200);
    expect((await getJson('/api/traces')).count).toBe(0);
  });
});