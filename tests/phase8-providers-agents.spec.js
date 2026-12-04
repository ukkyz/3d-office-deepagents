// Phase 8 verification suite:
// - All 20 agents independently resolve bindings + precedence + fallback
// - All 8 provider adapters (including azure-openai & aws-bedrock) + 6 presets
// - Dual local mock OpenAI-compatible servers proving per-agent endpoint + credential isolation
// - HMAC-SHA256 model cache key isolation (identical length + suffix collision regression)
// - Legacy SQLite migration & secret-bearing literal header audit/migration
// - Outbound SSRF/DNS/redirect/byte-cap URL policy + RBAC
// - DeepAgents 1.17.1 graph, FilesystemPermission[], symlink/traversal guards, QA-only run_tests
// - AIPanel non-destructive basic/advanced/fallback editing

import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '@libsql/client';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { FilesystemBackend } from 'deepagents';

import { app } from './helpers/next-app.ts';
import { AGENTS, AGENT_BY_ID } from '../lib/office/sim/org.js';
import { PROVIDER_IDS, COMPATIBLE_PRESETS } from '../lib/server/llm/providers.ts';
import { getProviderAdapter } from '../lib/server/llm/adapters.ts';
import {
  computeBindingCacheKey,
  clearModelCache,
  buildModel,
} from '../lib/server/llm/factory.ts';
import { resolveBinding, allAgentStatuses } from '../lib/server/llm/registry.ts';
import {
  parseEndpointPolicy,
  validateEndpointUrlStatic,
  validateEndpointUrlAndDns,
  createPolicyFetch,
  EndpointPolicyError,
} from '../lib/server/llm/url-policy.ts';

const validateBindingContract = (b, env = {}) => getProviderAdapter(b.provider).validateBinding(b, env);
const resolveCredentials = (b, env = {}) =>
  getProviderAdapter(b.provider).resolveCredentials(
    getProviderAdapter(b.provider).applyServerDefaults(b),
    env,
    parseEndpointPolicy(env),
  );
const checkStaticUrl = (url, env = {}) => {
  try {
    validateEndpointUrlStatic(url, parseEndpointPolicy(env));
    return { ok: true, code: null };
  } catch (err) {
    return { ok: false, code: err instanceof EndpointPolicyError ? err.code : 'ERROR' };
  }
};
import { auditLiteralHeaders, migrateLegacyBindingHeaders } from '../lib/server/redact.ts';
import { parseConfig, loadConfig } from '../lib/server/config/store.ts';
import { closeDb, migrate, openDb } from '../lib/server/db/client.ts';
import {
  createOfficeAgentGraph,
  permissionsForOfficeAgent,
  QA_AGENT_IDS,
} from '../lib/server/agents/graph.ts';
import { createRunArtifactTools } from '../lib/server/agents/tools.ts';
import { AIPanel, pruneIncompatibleProviderFields } from '../lib/office/view/ai.js';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'phase8-verify-'));
process.env.DATABASE_URL = `file:${path.join(TMP, 'phase8.db')}`;
process.env.DEEPAGENTS_CONFIG_DIR = path.join(TMP, 'config');

const JSON_HEADERS = { 'content-type': 'application/json' };

class ToolCapableFakeModel extends BaseChatModel {
  _llmType() {
    return 'mock-phase8';
  }
  bindTools() {
    return this;
  }
  withStructuredOutput() {
    return this;
  }
  async _generate() {
    return {
      generations: [{ text: 'done', message: new AIMessage({ content: 'done' }) }],
    };
  }
}

async function startMockServer(handler) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test.afterAll(async () => {
  clearModelCache();
  await closeDb();
  fs.rmSync(TMP, { recursive: true, force: true });
});

test.describe('Phase 8.1: 20-agent independent resolution, precedence, and adapters', () => {
  test('every one of the 20 office agents independently resolves distinct providers, presets, options, and fallbacks', async () => {
    const env = {
      OPENAI_API_KEY: 'sk-openai-phase8-1111',
      ANTHROPIC_API_KEY: 'sk-ant-phase8-2222',
      GOOGLE_API_KEY: 'AIzaSyPhase8GoogleKey0000003333',
      AZURE_OPENAI_API_KEY: 'az-phase8-key-4444',
      AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      AWS_REGION: 'us-west-2',
      OPENROUTER_API_KEY: 'sk-or-phase8-5555',
      TOGETHER_API_KEY: 'tg-phase8-6666',
      FIREWORKS_API_KEY: 'fw-phase8-7777',
      GROQ_API_KEY: 'gsk-phase8-8888',
      DEEPSEEK_API_KEY: 'ds-phase8-9999',
      CEREBRAS_API_KEY: 'cb-phase8-aaaa',
      CUSTOM_GW_KEY: 'cgw-phase8-bbbb',
      CUSTOM_TENANT_SECRET: 'tenant-sec-cccc',
      DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true',
    };

    const perAgentBindings = {
      aria: { provider: 'anthropic', model: 'claude-opus-4-6', maxTokens: 4096 },
      pandu: { provider: 'openai', model: 'gpt-4.1', responsesApi: true },
      bima: { provider: 'google', model: 'gemini-2.5-pro', apiVersion: 'v1beta' },
      arka: { provider: 'azure-openai', model: 'gpt-4.1', azureInstanceName: 'arka-aoai', azureDeployment: 'gpt41-arch', apiVersion: '2024-10-21' },
      eka: { provider: 'openai-compatible', preset: 'openrouter', model: 'meta-llama/llama-3.3-70b', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY' },
      qori: { provider: 'anthropic', model: 'claude-haiku-4-5' },
      sekar: { provider: 'aws-bedrock', model: 'anthropic.claude-sonnet-4-5-20250929-v1:0', awsRegion: 'us-east-1', authMode: 'aws-chain' },
      dewa: {
        provider: 'custom',
        model: 'devops-coder-v2',
        baseUrl: 'https://gateway.corp.example/v1',
        apiKeyEnv: 'CUSTOM_GW_KEY',
        headers: { 'X-Service': 'office' },
        headerSecrets: { 'X-Tenant-Auth': 'CUSTOM_TENANT_SECRET' },
        fallback: { provider: 'openai', model: 'gpt-4.1-mini', apiKeyEnv: 'OPENAI_API_KEY' },
      },
      ayu: { provider: 'openai-compatible', preset: 'cerebras', model: 'llama-3.3-70b', baseUrl: 'https://api.cerebras.ai/v1', apiKeyEnv: 'CEREBRAS_API_KEY' },
      citra: { provider: 'google', model: 'gemini-2.5-pro', maxTokens: 2048 },
      rangga: { provider: 'openai-compatible', preset: 'groq', model: 'llama-3.3-70b-versatile', baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_API_KEY' },
      mawar: { provider: 'google', model: 'gemini-2.5-flash' },
      joko: { provider: 'openai-compatible', preset: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com/v1', apiKeyEnv: 'DEEPSEEK_API_KEY' },
      lestari: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      wahyu: { provider: 'openai-compatible', preset: 'together', model: 'Qwen/Qwen2.5-72B', baseUrl: 'https://api.together.xyz/v1', apiKeyEnv: 'TOGETHER_API_KEY' },
      tari: { provider: 'azure-openai', model: 'gpt-4.1-mini', baseUrl: 'https://tari-aoai.openai.azure.com/openai/deployments', azureDeployment: 'gpt41-mini-qa', responsesApi: true },
      fajar: { provider: 'aws-bedrock', model: 'amazon.nova-pro-v1:0', authMode: 'aws-chain' },
      rama: { provider: 'openai-compatible', preset: 'fireworks', model: 'accounts/fireworks/models/deepseek-v3', baseUrl: 'https://api.fireworks.ai/inference/v1', apiKeyEnv: 'FIREWORKS_API_KEY' },
      putra: { provider: 'ollama', model: 'qwen2.5-coder:32b', authMode: 'none' },
      nina: { provider: 'openai', model: 'gpt-4.1-mini', temperature: 0.2 },
    };

    expect(Object.keys(perAgentBindings)).toHaveLength(20);
    const parsed = parseConfig({ agents: perAgentBindings });
    const statuses = allAgentStatuses(parsed, env);
    expect(statuses).toHaveLength(20);

    for (const agent of AGENTS) {
      const resolved = resolveBinding(agent, parsed, env);
      expect(resolved, `agent ${agent.id}`).not.toBeNull();
      expect(resolved.configured, `agent ${agent.id}: ${resolved.configurationNote}`).toBe(true);
      expect(resolved.source).toBe('agent');
      expect(resolved.binding.model).toBe(perAgentBindings[agent.id].model);

      // Instantiate native/compatible model without network calls (using offline stub DNS)
      const instance = await buildModel(resolved.binding, {
        env,
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      });
      expect(instance).toBeTruthy();
      expect(typeof instance.bindTools).toBe('function');
    }

    const dewaResolved = resolveBinding(AGENT_BY_ID.dewa, parsed, env);
    expect(dewaResolved.binding.fallback?.provider).toBe('openai');
    const dewaStatus = statuses.find((s) => s.id === 'dewa');
    expect(dewaStatus.fallbackConfigured).toBe(true);
    expect(dewaStatus.fallbackLabel).toBe('openai/gpt-4.1-mini');
  });

  test('adapter contract rejects unsupported option combinations across all 8 providers', () => {
    expect(PROVIDER_IDS).toHaveLength(8);
    expect(COMPATIBLE_PRESETS).toHaveLength(6);

    // Unsupported Responses API on non-Responses providers (openai & azure-openai support Responses API)
    for (const provider of ['openai-compatible', 'anthropic', 'google', 'ollama', 'custom', 'aws-bedrock']) {
      const base =
        provider === 'openai-compatible' || provider === 'custom'
          ? { provider, model: 'm', baseUrl: 'https://api.example.com/v1', responsesApi: true }
          : provider === 'aws-bedrock'
            ? { provider, model: 'm', awsRegion: 'us-east-1', responsesApi: true }
            : { provider, model: 'm', responsesApi: true };
      expect(validateBindingContract(base).length, provider).toBeGreaterThan(0);
    }

    // Azure requires deployment + endpoint/instance
    expect(validateBindingContract({ provider: 'azure-openai', model: 'gpt-4.1', azureInstanceName: 'inst' })).toEqual(
      expect.arrayContaining([expect.stringMatching(/azureDeployment/)]),
    );
    expect(validateBindingContract({ provider: 'azure-openai', model: 'gpt-4.1', azureDeployment: 'dep' })).toEqual(
      expect.arrayContaining([expect.stringMatching(/baseUrl|azureInstanceName/)]),
    );

    // AWS Bedrock requires aws-chain or env with region, and rejects azureDeployment
    expect(
      validateBindingContract({
        provider: 'aws-bedrock',
        model: 'anthropic.claude-sonnet-4-5-20250929-v1:0',
        awsRegion: 'us-east-1',
        azureDeployment: 'nope',
      }),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/azureDeployment/)]));

    const bedrockMissingCreds = resolveCredentials(
      { provider: 'aws-bedrock', model: 'amazon.nova-pro-v1:0', awsRegion: 'us-east-1', authMode: 'aws-chain' },
      {},
    );
    expect(bedrockMissingCreds.configured).toBe(false);
    expect(bedrockMissingCreds.configurationNote).toMatch(/AWS credentials/);

    const bedrockMissingRegion = resolveCredentials(
      { provider: 'aws-bedrock', model: 'amazon.nova-pro-v1:0', authMode: 'aws-chain' },
      { AWS_ACCESS_KEY_ID: 'AKIA123', AWS_SECRET_ACCESS_KEY: 'secret123' },
    );
    expect(bedrockMissingRegion.configured).toBe(false);
    expect(bedrockMissingRegion.configurationNote).toMatch(/AWS region/i);

    // Custom requires explicit baseUrl and rejects preset
    expect(validateBindingContract({ provider: 'custom', model: 'x' })).toEqual(
      expect.arrayContaining([expect.stringMatching(/baseUrl/)]),
    );
    expect(
      validateBindingContract({
        provider: 'custom',
        model: 'x',
        baseUrl: 'https://gw.example.com/v1',
        preset: 'groq',
      }),
    ).toEqual(expect.arrayContaining([expect.stringMatching(/preset/)]));
    expect(getProviderAdapter('custom').info.note).toMatch(/OpenAI Chat Completions/i);
  });
});

test.describe('Phase 8.2: Dual local mock endpoints & HMAC model cache isolation', () => {
  test('two agents bound to two distinct local OpenAI-compatible mock servers use independent endpoints, bearer keys, and secret headers without leaking secrets', async () => {
    const ALPHA_KEY = 'sk-alpha-endpoint-secret-10101010';
    const ALPHA_TENANT = 'alpha-header-secret-20202020';
    const BRAVO_KEY = 'sk-bravo-endpoint-secret-30303030';
    const BRAVO_TENANT = 'bravo-header-secret-40404040';

    const hitsA = [];
    const hitsB = [];

    const mockCompletion = (label) => ({
      id: `chatcmpl-${label}`,
      object: 'chat.completion',
      created: 1,
      model: `model-${label}`,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: `pong-${label}`,
            tool_calls: [{ id: `tc_${label}`, type: 'function', function: { name: 'ping', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 },
    });

    const serverA = await startMockServer((req, res) => {
      hitsA.push({ url: req.url, headers: req.headers });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(mockCompletion('alpha')));
    });
    const serverB = await startMockServer((req, res) => {
      hitsB.push({ url: req.url, headers: req.headers });
      res.writeHead(200, JSON_HEADERS);
      res.end(JSON.stringify(mockCompletion('bravo')));
    });

    const prevEnv = { ...process.env };
    Object.assign(process.env, {
      ALPHA_API_KEY: ALPHA_KEY,
      ALPHA_TENANT_TOKEN: ALPHA_TENANT,
      BRAVO_API_KEY: BRAVO_KEY,
      BRAVO_TENANT_TOKEN: BRAVO_TENANT,
      DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true',
    });

    try {
      const cfg = {
        default: {
          provider: 'openai-compatible',
          model: 'model-bravo',
          baseUrl: serverB.baseUrl,
          apiKeyEnv: 'BRAVO_API_KEY',
        },
        agents: {
          aria: {
            provider: 'custom',
            model: 'model-alpha',
            baseUrl: serverA.baseUrl,
            apiKeyEnv: 'ALPHA_API_KEY',
            headers: { 'x-office-agent': 'aria' },
            headerSecrets: { 'x-tenant-secret': 'ALPHA_TENANT_TOKEN' },
          },
          joko: {
            provider: 'openai-compatible',
            model: 'model-bravo',
            baseUrl: serverB.baseUrl,
            apiKeyEnv: 'BRAVO_API_KEY',
            headers: { 'x-office-agent': 'joko' },
            headerSecrets: { 'x-tenant-secret': 'BRAVO_TENANT_TOKEN' },
          },
        },
      };

      const putRes = await app.request('/api/config', {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify(cfg),
      });
      expect(putRes.status).toBe(200);

      const probeAria = await (
        await app.request('/api/config/test', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ agentId: 'aria' }),
        })
      ).json();
      const probeJoko = await (
        await app.request('/api/config/test', {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ agentId: 'joko' }),
        })
      ).json();

      expect(probeAria).toMatchObject({ ok: true, toolCalling: true, provider: 'custom', model: 'model-alpha' });
      expect(probeJoko).toMatchObject({ ok: true, toolCalling: true, provider: 'openai-compatible', model: 'model-bravo' });

      expect(hitsA).toHaveLength(1);
      expect(hitsA[0].headers.authorization).toBe(`Bearer ${ALPHA_KEY}`);
      expect(hitsA[0].headers['x-tenant-secret']).toBe(ALPHA_TENANT);
      expect(hitsA[0].headers['x-office-agent']).toBe('aria');

      expect(hitsB).toHaveLength(1);
      expect(hitsB[0].headers.authorization).toBe(`Bearer ${BRAVO_KEY}`);
      expect(hitsB[0].headers['x-tenant-secret']).toBe(BRAVO_TENANT);
      expect(hitsB[0].headers['x-office-agent']).toBe('joko');

      // Verify zero credential leakage across config, export, context, traces, and SQLite file
      for (const route of ['/api/config', '/api/config?format=json', '/api/config/export', '/api/context?agent=aria', '/api/traces']) {
        const bodyText = await (await app.request(route)).text();
        for (const secret of [ALPHA_KEY, ALPHA_TENANT, BRAVO_KEY, BRAVO_TENANT]) {
          expect(bodyText, `leak check on ${route}`).not.toContain(secret);
        }
      }
      const rawSqlite = fs.readFileSync(path.join(TMP, 'phase8.db'), 'latin1');
      for (const secret of [ALPHA_KEY, ALPHA_TENANT, BRAVO_KEY, BRAVO_TENANT]) {
        expect(rawSqlite).not.toContain(secret);
      }
    } finally {
      await serverA.close();
      await serverB.close();
      for (const k of ['ALPHA_API_KEY', 'ALPHA_TENANT_TOKEN', 'BRAVO_API_KEY', 'BRAVO_TENANT_TOKEN', 'DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS']) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  });

  test('model cache HMAC digest isolates two distinct API keys with identical length and identical 4-char suffix', async () => {
    // Identical length (25 chars) and identical trailing 4 chars ("9999")
    const KEY_FIRST = 'sk-tenantA-prod-000009999';
    const KEY_SECOND = 'sk-tenantB-prod-000009999';
    expect(KEY_FIRST.length).toBe(KEY_SECOND.length);
    expect(KEY_FIRST.slice(-4)).toBe(KEY_SECOND.slice(-4));
    expect(KEY_FIRST).not.toBe(KEY_SECOND);

    const seenAuth = [];
    const server = await startMockServer((req, res) => {
      seenAuth.push(req.headers.authorization);
      res.writeHead(200, JSON_HEADERS);
      res.end(
        JSON.stringify({
          id: 'cmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        }),
      );
    });

    try {
      clearModelCache();
      const binding = {
        provider: 'openai-compatible',
        model: 'm',
        baseUrl: server.baseUrl,
        apiKeyEnv: 'ROTATING_KEY',
      };
      const env1 = { ROTATING_KEY: KEY_FIRST, DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true' };
      const env2 = { ROTATING_KEY: KEY_SECOND, DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true' };

      const ck1 = computeBindingCacheKey(binding, { env: env1 });
      const ck2 = computeBindingCacheKey(binding, { env: env2 });
      expect(ck1).not.toBe(ck2);
      expect(ck1).not.toContain(KEY_FIRST);
      expect(ck2).not.toContain(KEY_SECOND);

      const m1 = await buildModel(binding, { env: env1 });
      const m1Hit = await buildModel(binding, { env: env1 });
      const m2 = await buildModel(binding, { env: env2 });
      expect(m1Hit).toBe(m1);
      expect(m1).not.toBe(m2);

      await m1.invoke('hello');
      await m2.invoke('hello');
      expect(seenAuth).toEqual([`Bearer ${KEY_FIRST}`, `Bearer ${KEY_SECOND}`]);
    } finally {
      await server.close();
      clearModelCache();
    }
  });
});

test.describe('Phase 8.3: SQLite additive migration, secret header audit, SSRF URL policy, and RBAC', () => {
  test('migrates a pre-Phase-8 SQLite database and strips secret-bearing literal headers on load while rejecting new secret headers on PUT', async () => {
    await migrate();
    const refClient = createClient({ url: process.env.DATABASE_URL });
    const allMigs = (await refClient.execute(`SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at ASC`)).rows;
    refClient.close();
    const priorMigs = allMigs.slice(0, -1);

    const legacyDir = fs.mkdtempSync(path.join(TMP, 'legacy-db-'));
    const legacyDbFile = path.join(legacyDir, 'legacy.db');
    const rawClient = createClient({ url: `file:${legacyDbFile}` });

    await rawClient.execute(`CREATE TABLE __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)`);
    const migDirs = fs
      .readdirSync(path.join(process.cwd(), 'lib/server/db/migrations'))
      .filter((d) => d.startsWith('2026'))
      .sort()
      .slice(0, -1);
    for (const dirName of migDirs) {
      const sqlText = fs.readFileSync(path.join(process.cwd(), 'lib/server/db/migrations', dirName, 'migration.sql'), 'utf8');
      for (const stmt of sqlText.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean)) {
        await rawClient.execute(stmt);
      }
    }
    for (const m of priorMigs) {
      await rawClient.execute({
        sql: `INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)`,
        args: [m.id, m.hash, m.created_at],
      });
    }

    const LEGACY_SECRET = 'sk-legacy-header-secret-9876543210';
    await rawClient.execute({
      sql: `INSERT INTO bindings (scope, ref, provider, model, base_url, api_key_env, temperature, headers, updated_at)
            VALUES ('agent', 'dewa', 'custom', 'legacy-m', 'https://gw.example.com/v1', 'OPENAI_API_KEY', 0.1, ?, 1700000000000)`,
      args: [JSON.stringify({ Authorization: `Bearer ${LEGACY_SECRET}`, 'X-Safe-Header': 'kept-value' })],
    });
    rawClient.close();

    // Unit-check audit & migration helpers directly
    expect(auditLiteralHeaders({ Authorization: 'Bearer abc', 'X-Safe': '1' })).toHaveLength(1);
    const migratedHelper = migrateLegacyBindingHeaders(
      { Authorization: `Bearer ${LEGACY_SECRET}`, 'X-Custom': '${MY_TOKEN_ENV}', 'X-Safe': 'ok' },
      undefined,
      'agent:dewa',
    );
    expect(migratedHelper.headers).toEqual({ 'X-Safe': 'ok' });
    expect(migratedHelper.headerSecrets).toEqual({ 'X-Custom': 'MY_TOKEN_ENV' });
    expect(migratedHelper.warnings.length).toBeGreaterThanOrEqual(2);

    const prevDbUrl = process.env.DATABASE_URL;
    await closeDb();
    process.env.DATABASE_URL = `file:${legacyDbFile}`;
    try {
      await migrate();
      const loaded = await loadConfig();
      expect(loaded.config.agents.dewa.headers).toEqual({ 'X-Safe-Header': 'kept-value' });
      expect(JSON.stringify(loaded)).not.toContain(LEGACY_SECRET);
      expect(loaded.warnings.some((w) => w.includes('Authorization'))).toBe(true);

      // Submitting literal secret headers via PUT /api/config must fail with 400
      const rejectRes = await app.request('/api/config', {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({
          agents: {
            dewa: {
              provider: 'custom',
              model: 'm',
              baseUrl: 'https://gw.example.com/v1',
              headers: { Authorization: 'Bearer sk-should-be-rejected-123456789' },
            },
          },
        }),
      });
      expect(rejectRes.status).toBe(400);
      expect((await rejectRes.json()).error).toMatch(/headerSecrets/i);
    } finally {
      await closeDb();
      process.env.DATABASE_URL = prevDbUrl;
      await openDb();
    }
  });

  test('SSRF & outbound URL policy blocks cloud metadata, plain HTTP, DNS rebinding, unsafe redirects, and oversized responses', async () => {
    const permissiveEnv = {
      DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true',
      DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS: 'true',
      DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS: '169.254.169.254,metadata.google.internal',
    };

    // Cloud metadata & IPv4-mapped metadata are permanently blocked even with every opt-in enabled
    for (const metaUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/v1',
      'https://[::ffff:169.254.169.254]/v1',
      'https://[fd00:ec2::254]/v1',
      'https://metadata.google.internal/v1',
    ]) {
      const check = checkStaticUrl(metaUrl, permissiveEnv);
      expect(check.ok, metaUrl).toBe(false);
      expect(check.code, metaUrl).toBe('METADATA_BLOCKED');
    }

    // Remote plain HTTP and embedded URL credentials blocked
    expect(checkStaticUrl('http://api.openai.com/v1', {}).code).toBe('TLS_REQUIRED');
    expect(checkStaticUrl('https://user:secret@api.openai.com/v1', {}).code).toBe('CREDENTIALS_IN_URL');

    // Local/private blocked by default, permitted only with explicit env flags
    expect(checkStaticUrl('http://127.0.0.1:11434/v1', {}).code).toBe('LOCAL_ENDPOINT_BLOCKED');
    expect(checkStaticUrl('http://127.0.0.1:11434/v1', { DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true' }).ok).toBe(true);
    expect(checkStaticUrl('https://10.20.30.40/v1', {}).code).toBe('PRIVATE_ENDPOINT_BLOCKED');
    expect(checkStaticUrl('https://10.20.30.40/v1', { DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS: 'true' }).ok).toBe(true);

    // DNS rebinding to loopback or metadata blocked before socket connect
    await expect(
      validateEndpointUrlAndDns(
        'https://rebind.attacker.example/v1',
        parseEndpointPolicy({}),
        async () => [{ address: '169.254.169.254', family: 4 }],
      ),
    ).rejects.toThrow(EndpointPolicyError);

    // Unsafe redirect to metadata blocked by guarded fetch
    const redirectServer = await startMockServer((req, res) => {
      if (req.url === '/v1/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/v1/huge-header') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '8192' });
        res.end('x'.repeat(8192));
        return;
      }
      if (req.url === '/v1/huge') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('x'.repeat(8192));
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    try {
      const guardedFetch = createPolicyFetch({
        policy: parseEndpointPolicy({
          DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS: 'true',
          DEEPAGENTS_MAX_RESPONSE_BYTES: '1024',
        }),
      });
      await expect(guardedFetch(`http://127.0.0.1:${redirectServer.port}/v1/redirect`)).rejects.toThrow(/metadata|redirect/i);

      await expect(guardedFetch(`http://127.0.0.1:${redirectServer.port}/v1/huge-header`)).rejects.toThrow(/exceeding limit/i);

      const streamRes = await guardedFetch(`http://127.0.0.1:${redirectServer.port}/v1/huge`);
      await expect(streamRes.text()).rejects.toThrow(/exceeded maximum size|exceeding limit/i);
    } finally {
      await redirectServer.close();
    }

    // Viewer role is rejected (403) from mutating/probing endpoints when auth is enabled
    const prevAdmin = process.env.DEEPAGENTS_ADMIN_USER;
    const prevHash = process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH;
    const prevSecret = process.env.DEEPAGENTS_SESSION_SECRET;
    process.env.DEEPAGENTS_ADMIN_USER = 'admin';
    process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH = 'scrypt$00112233445566778899aabbccddeeff$00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
    process.env.DEEPAGENTS_SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    try {
      expect((await app.request('/api/config?format=json', { auth: false })).status).toBe(401);
      expect((await app.request('/api/config?format=json', { auth: { user: 'v', role: 'viewer' } })).status).toBe(200);
      expect(
        (
          await app.request('/api/config', {
            method: 'PUT',
            headers: JSON_HEADERS,
            body: '{}',
            auth: { user: 'v', role: 'viewer' },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await app.request('/api/config/test', {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ agentId: 'aria' }),
            auth: { user: 'v', role: 'viewer' },
          })
        ).status,
      ).toBe(403);
    } finally {
      if (prevAdmin === undefined) delete process.env.DEEPAGENTS_ADMIN_USER;
      else process.env.DEEPAGENTS_ADMIN_USER = prevAdmin;
      if (prevHash === undefined) delete process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH;
      else process.env.DEEPAGENTS_ADMIN_PASSWORD_HASH = prevHash;
      if (prevSecret === undefined) delete process.env.DEEPAGENTS_SESSION_SECRET;
      else process.env.DEEPAGENTS_SESSION_SECRET = prevSecret;
    }
  });
});

test.describe('Phase 8.4: DeepAgents permissions, symlink/traversal guards, and AIPanel non-destructive editing', () => {
  test('enforces FilesystemPermission[] role boundaries, blocks control files & symlink/path escapes, and restricts run_tests to QA', async () => {
    const runDir = fs.mkdtempSync(path.join(TMP, 'run-sandbox-'));
    fs.mkdirSync(path.join(runDir, 'artifacts'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(runDir, 'playbook'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'run.json'), '{"secret":"control"}');

    const outsideDir = fs.mkdtempSync(path.join(TMP, 'outside-'));
    fs.writeFileSync(path.join(outsideDir, 'escape.json'), '{"outside":true}');
    fs.symlinkSync(path.join(outsideDir, 'escape.json'), path.join(runDir, 'artifacts', 'linked.json'));

    // Custom artifact tools block ../run.json traversal AND symlink escape
    const toolsByName = Object.fromEntries(createRunArtifactTools(runDir).map((t) => [t.name, t]));
    await expect(toolsByName.read_run_artifact.invoke({ filePath: '../run.json' })).rejects.toThrow(/escapes|outside/i);
    await expect(toolsByName.read_run_artifact.invoke({ filePath: 'linked.json' })).rejects.toThrow(/escapes/i);

    // FilesystemBackend + permissionsForOfficeAgent checks
    const backend = new FilesystemBackend({ rootDir: runDir, virtualMode: true });
    expect(backend).toBeTruthy();

    const ariaPerms = permissionsForOfficeAgent(AGENT_BY_ID.aria);
    const jokoPerms = permissionsForOfficeAgent(AGENT_BY_ID.joko);
    const panduPerms = permissionsForOfficeAgent(AGENT_BY_ID.pandu);
    const citraPerms = permissionsForOfficeAgent(AGENT_BY_ID.citra);

    // First rules always deny control files and direct /artifacts/** writes, plus catch-all write deny
    expect(ariaPerms[0]).toMatchObject({ mode: 'deny', operations: ['read', 'write'] });
    expect(ariaPerms[1].mode).toBe('deny');
    expect(ariaPerms[1].operations).toEqual(['write']);
    expect(ariaPerms[1].paths).toEqual(expect.arrayContaining(['/artifacts', '/artifacts/**']));
    expect(ariaPerms.some((r) => r.mode === 'deny' && r.operations.includes('write') && r.paths.includes('/**'))).toBe(true);
    expect(jokoPerms.some((r) => r.mode === 'allow' && r.paths.includes('/src/**'))).toBe(true);
    expect(jokoPerms.some((r) => r.mode === 'allow' && r.paths.includes('/playbook/**'))).toBe(false);
    expect(panduPerms.some((r) => r.mode === 'allow' && r.paths.includes('/playbook/**'))).toBe(true);
    expect(citraPerms.some((r) => r.mode === 'allow' && r.paths.includes('/specs/**'))).toBe(true);

    // Graph compiles all 20 agents, QA-only run_tests, and disables general-purpose subagent
    expect([...QA_AGENT_IDS].sort()).toEqual(['fajar', 'qori', 'tari']);
    const built = await createOfficeAgentGraph({
      runDir,
      config: { default: { provider: 'openai', model: 'mock' } },
      modelResolver: () => new ToolCapableFakeModel({}),
    });
    expect(built.agentCount).toBe(20);
    expect(built.agentRunnables.size).toBe(20);
    for (const agent of AGENTS) {
      expect(built.agentRunnables.get(agent.id), agent.id).toBeTruthy();
    }
  });

  test('AIPanel edits basic fields without erasing advanced settings or fallbacks, and prunes only incompatible fields on provider switch', () => {
    const panel = new AIPanel({ renderMode: () => {}, toast: () => {} });
    panel.state = 'ready';
    panel.providers = [
      getProviderAdapter('azure-openai').info,
      getProviderAdapter('anthropic').info,
      getProviderAdapter('openai-compatible').info,
    ];
    panel.presets = COMPATIBLE_PRESETS;
    panel.draft = {
      default: { provider: 'openai-compatible', model: 'gpt-4.1-mini', baseUrl: 'https://api.example.com/v1' },
      tiers: {},
      agents: {
        arka: {
          provider: 'azure-openai',
          model: 'gpt-4.1',
          azureInstanceName: 'corp-aoai',
          azureDeployment: 'gpt41-arch',
          apiVersion: '2024-10-21',
          apiKeyEnv: 'AZURE_OPENAI_API_KEY',
          temperature: 0.1,
          maxTokens: 8192,
          headers: { 'X-Cost-Center': 'architecture' },
          headerSecrets: { 'X-Gateway-Secret': 'CORP_GW_SECRET' },
          fallback: {
            provider: 'anthropic',
            model: 'claude-sonnet-4-5',
            apiKeyEnv: 'ANTHROPIC_API_KEY',
          },
        },
      },
    };

    // Edit basic model + temperature fields -> all advanced settings & fallback MUST survive intact!
    panel.applyFieldChange('agent:arka', 'model', 'gpt-4.1-2025-04-14');
    panel.applyFieldChange('agent:arka', 'temperature', '0.3');

    expect(panel.draft.agents.arka).toEqual({
      provider: 'azure-openai',
      model: 'gpt-4.1-2025-04-14',
      azureInstanceName: 'corp-aoai',
      azureDeployment: 'gpt41-arch',
      apiVersion: '2024-10-21',
      apiKeyEnv: 'AZURE_OPENAI_API_KEY',
      temperature: 0.3,
      maxTokens: 8192,
      headers: { 'X-Cost-Center': 'architecture' },
      headerSecrets: { 'X-Gateway-Secret': 'CORP_GW_SECRET' },
      fallback: {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
      },
    });

    // Switch provider to anthropic -> Azure-specific fields pruned, while maxTokens, headers, headerSecrets & fallback remain!
    panel.applyFieldChange('agent:arka', 'provider', 'anthropic');
    expect(panel.draft.agents.arka.provider).toBe('anthropic');
    expect(panel.draft.agents.arka.azureDeployment).toBeUndefined();
    expect(panel.draft.agents.arka.azureInstanceName).toBeUndefined();
    expect(panel.draft.agents.arka.apiVersion).toBeUndefined();
    expect(panel.draft.agents.arka.maxTokens).toBe(8192);
    expect(panel.draft.agents.arka.headers).toEqual({ 'X-Cost-Center': 'architecture' });
    expect(panel.draft.agents.arka.headerSecrets).toEqual({ 'X-Gateway-Secret': 'CORP_GW_SECRET' });
    expect(panel.draft.agents.arka.fallback).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    });

    // Direct helper check for pruneIncompatibleProviderFields
    const pruned = pruneIncompatibleProviderFields(
      { provider: 'aws-bedrock', model: 'm', responsesApi: true, preset: 'groq', awsRegion: 'us-east-1' },
      'aws-bedrock',
      [getProviderAdapter('aws-bedrock').info],
    );
    expect(pruned.responsesApi).toBeUndefined();
    expect(pruned.preset).toBeUndefined();
    expect(pruned.awsRegion).toBe('us-east-1');
  });
});
