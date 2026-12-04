// SQLite persistence tests: migrations, seeding, durability, audit, probes and redaction.
// Each spec file gets its own temporary database; no network is touched.
import { test, expect } from '@playwright/test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desc, sql } from 'drizzle-orm';
import { app } from './helpers/next-app.ts';
import { closeDb, migrate, openDb } from '../lib/server/db/client.ts';
import { latestAudit, readBindings, readProbes } from '../lib/server/db/repository.ts';
import { bindings, configAudit } from '../lib/server/db/schema.ts';

const DIR = mkdtempSync(join(tmpdir(), 'ai-db-'));
const DB_PATH = join(DIR, 'test.db');
const CONFIG_DIR = join(DIR, 'config');
process.env.DATABASE_URL = `file:${DB_PATH}`;
process.env.DEEPAGENTS_CONFIG_DIR = CONFIG_DIR;

const JSON_HEADERS = { 'content-type': 'application/json' };
const getJson = async (path) => (await app.request(path)).json();
const putJson = (path, body) => app.request(path, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(body) });
const postJson = (path, body) => app.request(path, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });

test.afterAll(async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.DEEPAGENTS_CONFIG_DIR;
  await closeDb();
});

test('migrations apply and are idempotent', async () => {
  await migrate();
  await migrate();
  await closeDb();
  const db = await openDb(); // fresh client re-runs the migrator against the same file
  expect(Array.isArray(await db.select().from(bindings))).toBe(true);
  const tracked = await db.all(sql`select id from __drizzle_migrations`);
  expect(tracked.length).toBeGreaterThan(0);
});

test('an empty database seeds from the example file and records an audit row', async () => {
  mkdirSync(CONFIG_DIR, { recursive: true });
  copyFileSync(join(process.cwd(), 'config/agents.example.json'), join(CONFIG_DIR, 'agents.example.json'));

  const loaded = await getJson('/api/config');
  expect(loaded.source).toBe('example');
  expect(loaded.warnings).toEqual([]);
  expect(loaded.config.default.model).toBe('gpt-4.1-mini');
  expect(Object.keys(loaded.config.agents)).toEqual(expect.arrayContaining(['aria', 'joko', 'fajar']));

  const db = await openDb();
  const config = await readBindings(db);
  expect(config.tiers['2'].model).toBe('qwen2.5-coder:32b');
  const audit = await latestAudit(db);
  expect(audit).toMatchObject({ action: 'seed', actor: 'system' });
  expect(audit.summary.added).toEqual(expect.arrayContaining(['default', 'tier:0', 'tier:2', 'agent:aria']));
});

test('a PUT survives reopening the same file with a fresh client', async () => {
  const config = {
    default: { provider: 'openai', model: 'durable-model', apiKeyEnv: 'OPENAI_API_KEY', temperature: 0.3 },
  };
  const res = await putJson('/api/config', config);
  expect(res.status).toBe(200);

  await closeDb();
  const db = await openDb();
  expect(await readBindings(db)).toEqual(config);
});

test('repeated PUTs keep exactly one row per scope and ref', async () => {
  const config = {
    default: { provider: 'openai', model: 'm1' },
    tiers: {
      0: { provider: 'anthropic', model: 'c' },
      2: { provider: 'ollama', model: 'llama3.3' },
    },
    agents: {
      aria: { provider: 'openai', model: 'm2' },
      joko: { provider: 'openai', model: 'm3' },
    },
  };
  expect((await putJson('/api/config', config)).status).toBe(200);
  expect((await putJson('/api/config', config)).status).toBe(200);

  const db = await openDb();
  const rows = await db.select().from(bindings);
  const keys = rows.map((row) => `${row.scope}:${row.ref}`);
  expect(rows).toHaveLength(5);
  expect(new Set(keys).size).toBe(keys.length);
});

test('every change writes an audit row with a diff summary', async () => {
  const db = await openDb();
  await putJson('/api/config', {
    default: { provider: 'openai', model: 'one' },
    tiers: { 1: { provider: 'anthropic', model: 'tier-one' } },
    agents: { aria: { provider: 'openai', model: 'aria-one' } },
  });
  const before = (await db.select().from(configAudit)).length;

  await putJson('/api/config', {
    default: { provider: 'openai', model: 'two' },
    agents: {
      aria: { provider: 'openai', model: 'aria-one' },
      joko: { provider: 'openai', model: 'joko-two' },
    },
  });

  const rows = await db.select().from(configAudit).orderBy(desc(configAudit.id));
  expect(rows).toHaveLength(before + 1);
  expect(rows[0].action).toBe('put');
  expect(rows[0].actor).toBe('operator');
  expect(rows[0].summary.changed).toContain('default');
  expect(rows[0].summary.added).toContain('agent:joko');
  expect(rows[0].summary.removed).toContain('tier:1');
});

test('probe results are persisted and returned by GET /api/config', async () => {
  const binding = {
    provider: 'openai-compatible',
    model: 'probe-model',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKeyEnv: 'KEY_THAT_IS_NOT_SET',
  };
  const res = await postJson('/api/config/test', { agentId: 'joko', binding });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ ok: false, configured: false, toolCalling: false });

  const scoped = await postJson('/api/config/test', { scope: 'tier:2', binding });
  expect(scoped.status).toBe(200);

  const config = await getJson('/api/config');
  expect(config.probes['agent:joko']).toMatchObject({ ok: false, toolCalling: false });
  expect(config.probes['agent:joko'].error).toMatch(/KEY_THAT_IS_NOT_SET/);
  expect(config.probes['agent:joko'].checkedAt).toBeTruthy();
  expect(config.probes['tier:2']).toMatchObject({ ok: false, toolCalling: false });

  const stored = await readProbes(await openDb());
  expect(stored['agent:joko'].error).toMatch(/KEY_THAT_IS_NOT_SET/);
  expect(stored['tier:2'].latencyMs).toBeGreaterThanOrEqual(0);
});

test('unknown providers and bad apiKeyEnv are rejected without touching the DB', async () => {
  const db = await openDb();
  const before = JSON.stringify(await readBindings(db));
  const auditBefore = (await db.select().from(configAudit)).length;

  const badProvider = await putJson('/api/config', { default: { provider: 'bedrock', model: 'x' } });
  expect(badProvider.status).toBe(400);
  expect((await badProvider.json()).error).toMatch(/invalid provider configuration/);

  const badKey = await putJson('/api/config', {
    agents: { aria: { provider: 'openai', model: 'x', apiKeyEnv: 'not a var' } },
  });
  expect(badKey.status).toBe(400);
  expect((await badKey.json()).error).toMatch(/apiKeyEnv/);

  expect(JSON.stringify(await readBindings(db))).toBe(before);
  expect(await db.select().from(configAudit)).toHaveLength(auditBefore);
});

test('no key material appears in any API response or in the database file', async () => {
  const secret = 'sk-test-UNIQUE-SECRET-9f8e2a7c11';
  process.env.OPENAI_API_KEY = secret;
  try {
    const res = await putJson('/api/config', {
      default: { provider: 'openai', model: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' },
    });
    expect(res.status).toBe(200);

    for (const path of ['/api/health', '/api/config', '/api/agents', '/api/config/export', '/api/config?format=json']) {
      const text = await (await app.request(path)).text();
      expect(text, path).not.toContain(secret);
      expect(text, path).not.toContain(secret.slice(5));
    }

    await closeDb(); // checkpoint the WAL so the raw file is what an operator would copy
    for (const suffix of ['', '-wal', '-shm']) {
      const path = DB_PATH + suffix;
      if (!existsSync(path)) continue;
      const bytes = readFileSync(path);
      expect(bytes.includes(Buffer.from(secret)), path).toBe(false);
      expect(bytes.includes(Buffer.from(secret.slice(5))), path).toBe(false);
    }
  } finally {
    delete process.env.OPENAI_API_KEY;
  }
});
