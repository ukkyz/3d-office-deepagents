// Server-side tests for the provider layer and the /api configuration endpoints.
// No network: the only socket is a local OpenAI-compatible mock on 127.0.0.1.
import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { app } from './helpers/next-app.ts';
import { AGENT_BY_ID, AGENTS } from '../lib/office/sim/org.js';
import { closeDb, openDb } from '../lib/server/db/client.ts';
import { readBindings } from '../lib/server/db/repository.ts';
import { resolveBinding } from '../lib/server/llm/registry.ts';
import { PROVIDER_IDS, PROVIDERS } from '../lib/server/llm/providers.ts';
import { parseConfig } from '../lib/server/config/store.ts';

const DIR = mkdtempSync(join(tmpdir(), 'ai-config-'));
process.env.DATABASE_URL = `file:${join(DIR, 'test.db')}`;

const JSON_HEADERS = { 'content-type': 'application/json' };
const getJson = async (path) => (await app.request(path)).json();
const postJson = (path, body) => app.request(path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
const putJson = (path, body) => app.request(path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });

const SECRETS = {
  OPENAI_API_KEY: 'aaa4-9f8e2a7c11',
  ANTHROPIC_API_KEY: 'bbb4-7d1c9e5f22',
  DEEPSEEK_API_KEY: 'ccc4-2b3a8f6d33',
  MOCK_API_KEY: 'ddd4-5e6f1a2b44',
};

test.beforeAll(() => Object.assign(process.env, SECRETS));
test.afterAll(async () => {
  for (const path of Object.keys(SECRETS)) delete process.env[path];
  delete process.env.DEEPAGENTS_MODEL;
  await closeDb();
});

test.describe('binding resolution', () => {
  const config = {
    default: { provider: 'openai-compatible', model: 'gpt-4.1-mini', baseUrl: 'https://api.openai.example/v1', apiKeyEnv: 'OPENAI_API_KEY' },
    tiers: { 2: { provider: 'anthropic', model: 'claude-haiku-4' } },
    agents: {
      joko: { provider: 'openai-compatible', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.example/v1', apiKeyEnv: 'DEEPSEEK_API_KEY', temperature: 0.2 },
      ayu: { provider: 'anthropic', model: 'claude-sonnet-4-6', temperature: 0.7 },
    },
  };

  test('agent override beats tier default beats global default beats DEEPAGENTS_MODEL', () => {
    const joko = resolveBinding(AGENT_BY_ID.joko, config);
    expect(joko).toMatchObject({ source: 'agent', apiKeyEnv: 'DEEPSEEK_API_KEY', configured: true });
    expect(joko.binding).toMatchObject({ provider: 'openai-compatible', model: 'deepseek-chat', temperature: 0.2 });
    expect(joko.binding.baseUrl).toBe('https://api.deepseek.example/v1');

    const pandu = resolveBinding(AGENT_BY_ID.pandu, config); // tier 1 → global default
    expect(pandu).toMatchObject({ source: 'default', apiKeyEnv: 'OPENAI_API_KEY', configured: true });
    expect(pandu.binding.baseUrl).toBe('https://api.openai.example/v1');

    const bima = resolveBinding(AGENT_BY_ID.bima, {}, { DEEPAGENTS_MODEL: 'ollama:llama3.3' });
    expect(bima).toMatchObject({ source: 'env', binding: { provider: 'ollama', model: 'llama3.3' }, configured: false });

    expect(resolveBinding(AGENT_BY_ID.bima, {}, {})).toBeNull();
  });

  test('a tier that switches provider does not inherit the other provider endpoint or key', () => {
    const tari = resolveBinding(AGENT_BY_ID.tari, config); // tier 2 = anthropic
    expect(tari).toMatchObject({ source: 'tier', apiKeyEnv: 'ANTHROPIC_API_KEY', configured: true });
    expect(tari.binding).toMatchObject({ provider: 'anthropic', model: 'claude-haiku-4' });
    expect(tari.binding.baseUrl).toBeUndefined();
    expect(tari.binding.apiKeyEnv).toBeUndefined();
  });

  test('an agent may keep its tier provider and override only the model and temperature', () => {
    const ayu = resolveBinding(AGENT_BY_ID.ayu, config);
    expect(ayu).toMatchObject({ source: 'agent' });
    expect(ayu.binding).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-6', temperature: 0.7 });
  });

  test('every office agent resolves independently', async () => {
    await putJson('/api/config', config);
    const body = await getJson('/api/agents');
    expect(body.count).toBe(20);
    expect(body.agents).toHaveLength(AGENTS.length);
    const byId = Object.fromEntries(body.agents.map((a) => [a.id, a]));
    expect(byId.joko.label).toBe('openai-compatible/deepseek-chat');
    expect(byId.tari.label).toBe('anthropic/claude-haiku-4');
    expect(byId.aria).toMatchObject({ provider: 'openai-compatible', source: 'default' }); // no tier 0 default
    expect(body.tree.id).toBe('aria');
    expect(body.tree.children.length).toBe(7); // seven leads, the PMO included
  });
});

test.describe('secret redaction', () => {
  test('no key material appears in any /api response', async () => {
    await putJson('/api/config', {
      default: { provider: 'openai-compatible', model: 'gpt-4.1-mini', baseUrl: 'https://api.openai.example/v1', apiKeyEnv: 'OPENAI_API_KEY' },
      agents: { aria: { provider: 'anthropic', model: 'claude-opus-4-6', apiKeyEnv: 'ANTHROPIC_API_KEY' } },
    });
    for (const path of ['/api/health', '/api/config', '/api/agents']) {
      const text = await (await app.request(path)).text();
      for (const secret of Object.values(SECRETS)) {
        expect(text, path).not.toContain(secret);
        expect(text, path).not.toContain(secret.slice(5));
      }
    }
    const config = await getJson('/api/config');
    expect(config.agents.find((a) => a.id === 'aria')).toMatchObject({ configured: true, keyHint: '…5f22' });
    expect(config.agents.find((a) => a.id === 'aria')).not.toHaveProperty('apiKey');
    expect(JSON.stringify(config.config)).not.toContain('9f8e2a7c11');
  });

  test('a probe error never echoes the key', async () => {
    const res = await postJson('/api/config/test', {
      binding: { provider: 'openai-compatible', model: 'x', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'MOCK_API_KEY' },
    });
    const text = await res.text();
    expect(text).not.toContain(SECRETS.MOCK_API_KEY);
    expect(JSON.parse(text).ok).toBe(false);
  });
});

test.describe('catalog and schema validation', () => {
  test('the provider catalog is the single source of truth', () => {
    expect(PROVIDER_IDS).toEqual([
      'openai',
      'openai-compatible',
      'anthropic',
      'google',
      'ollama',
      'custom',
      'azure-openai',
      'aws-bedrock',
    ]);
    for (const p of PROVIDERS) {
      expect(p.label).toBeTruthy();
      expect(['openai-compatible', 'native-sdk']).toContain(p.adapter);
      expect(p.package).toMatch(/^@langchain\//);
    }
    const compatible = PROVIDERS.filter((p) => p.adapter === 'openai-compatible').map((p) => p.id);
    expect(compatible).toEqual(['openai-compatible', 'custom']);
  });

  test('unknown providers, bad keys and missing base URLs are rejected', () => {
    expect(() => parseConfig({ default: { provider: 'bedrock', model: 'x' } })).toThrow(/invalid provider configuration/);
    expect(() => parseConfig({ default: { provider: 'openai-compatible', model: 'x' } })).toThrow(/baseUrl/);
    expect(() => parseConfig({ tiers: { 9: { provider: 'openai', model: 'x' } } })).toThrow(/invalid provider configuration/);
    expect(() => parseConfig({ agents: { aria: { provider: 'openai', model: 'x', apiKeyEnv: 'not a var' } } })).toThrow(/apiKeyEnv/);
    expect(() => parseConfig({ agents: { aria: { provider: 'openai', model: 'x', apiKey: 'sk-nope' } } })).toThrow();
    expect(parseConfig({ agents: { aria: { provider: 'ollama', model: 'llama3.3', temperature: 0.4 } } }).agents.aria.temperature).toBe(0.4);
  });

  test('PUT /api/config persists, validates and rejects junk', async () => {
    const good = { default: { provider: 'openai', model: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' }, agents: { aria: { provider: 'anthropic', model: 'claude-opus-4-6' } } };
    const put = await putJson('/api/config', good);
    expect(put.status).toBe(200);
    const db = await openDb();
    expect((await readBindings(db)).agents.aria.model).toBe('claude-opus-4-6');

    const config = await getJson('/api/config');
    expect(config.source).toBe('file');
    expect(config.storage).toBe('sqlite');
    expect(config.agents.find((a) => a.id === 'aria')).toMatchObject({ provider: 'anthropic', source: 'agent', apiKeyEnv: 'ANTHROPIC_API_KEY' });

    const before = JSON.stringify(await readBindings(db));
    const bad = await putJson('/api/config', { default: { provider: 'nope', model: 'x' } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatch(/invalid provider configuration/);
    expect(JSON.stringify(await readBindings(db))).toBe(before);
  });
});

test.describe('capability probe', () => {
  const completion = {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: 1,
    model: 'mock-model',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'pong', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'ping', arguments: '{}' } }] },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  };

  async function withMock(handler, run) {
    const prevAllow = process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS;
    process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS = 'true';
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => handler(req, res, raw));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
      return await run(port);
    } finally {
      if (prevAllow === undefined) delete process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS;
      else process.env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS = prevAllow;
      await new Promise((resolve) => server.close(resolve));
    }
  }

  test('a working OpenAI-compatible binding reports ok, latency and tool calling', async () => {
    await withMock((req, res) => {
      if (req.url.endsWith('/chat/completions')) {
        res.writeHead(200, JSON_HEADERS);
        res.end(JSON.stringify(completion));
      } else {
        res.writeHead(404, JSON_HEADERS);
        res.end('{"error":"not found"}');
      }
    }, async (port) => {
      const binding = { provider: 'openai-compatible', model: 'mock-model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'MOCK_API_KEY' };
      const res = await postJson('/api/config/test', { agentId: 'joko', binding });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, configured: true, toolCalling: true, provider: 'openai-compatible', model: 'mock-model', agentId: 'joko' });
      expect(body.latencyMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(body)).not.toContain(SECRETS.MOCK_API_KEY);
    });
  });

  test('a missing key is a clear failure, not a crash', async () => {
    const res = await postJson('/api/config/test', {
      binding: { provider: 'openai-compatible', model: 'mock-model', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'KEY_THAT_IS_NOT_SET' },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, configured: false, toolCalling: false });
    expect(body.error).toMatch(/KEY_THAT_IS_NOT_SET is not set/);
  });

  test('a rejecting endpoint comes back as ok:false with the provider message', async () => {
    await withMock((req, res) => {
      res.writeHead(401, JSON_HEADERS);
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } }));
    }, async (port) => {
      const res = await postJson('/api/config/test', {
        binding: { provider: 'openai-compatible', model: 'mock-model', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'MOCK_API_KEY' },
      });
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/401|Incorrect API key/);
    });
  });

  test('an unknown provider or agent is a 4xx', async () => {
    expect((await postJson('/api/config/test', { agentId: 'nobody' })).status).toBe(404);
    expect((await postJson('/api/config/test', { binding: { provider: 'bedrock', model: 'x' } })).status).toBe(400);
    expect((await postJson('/api/config/test', {})).status).toBe(400);
    const partial = await postJson('/api/config/test', { binding: { provider: 'openai-compatible' } });
    expect(partial.status).toBe(400);
    expect((await partial.json()).error).toMatch(/invalid binding/);
  });
});

test.describe('health', () => {
  test('reports the deepagents version without touching the network', async () => {
    expect(await getJson('/api/health')).toMatchObject({ ok: true, deepagents: '1.17.1', name: '3d-office-deepagents' });
  });
});
