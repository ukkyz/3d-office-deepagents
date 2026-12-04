// Browser test for the AI Providers tab. The API is stubbed with page.route so the
// test never touches a provider; the last test simulates an unreachable API.
import { test, expect } from '@playwright/test';
import { AGENTS } from '../lib/office/sim/org.js';

const PROVIDERS = [
  { id: 'openai', label: 'OpenAI' },
  { id: 'openai-compatible', label: 'OpenAI-compatible gateway' },
  { id: 'anthropic', label: 'Anthropic' },
  { id: 'google', label: 'Google Gemini' },
  { id: 'ollama', label: 'Ollama' },
  { id: 'custom', label: 'Custom endpoint' },
];

const INHERITED = {
  provider: 'openai-compatible',
  model: 'gpt-4.1-mini',
  label: 'openai-compatible/gpt-4.1-mini',
  baseUrl: 'https://api.openai.example/v1',
  apiKeyEnv: 'OPENAI_API_KEY',
  temperature: 0,
  keyHint: null,
  configured: false,
  source: 'default',
};

function fixture(overrides = {}) {
  return {
    ok: true,
    source: 'example',
    warnings: [],
    providers: PROVIDERS,
    config: { default: { provider: 'openai-compatible', model: 'gpt-4.1-mini', baseUrl: 'https://api.openai.example/v1', apiKeyEnv: 'OPENAI_API_KEY' }, tiers: {}, agents: {} },
    agents: AGENTS.map((a) => ({ ...INHERITED, id: a.id, name: a.name, role: a.role, tier: a.tier, boss: a.boss, ...(overrides[a.id] || {}) })),
    configured: Object.keys(overrides).length > 0,
    liveRuns: false,
  };
}

function stubApi(page, state) {
  return page.route('**/api/**', async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === '/api/config/test') {
      state.probed = request.postDataJSON();
      return route.fulfill({
        json: { ok: true, provider: 'openai-compatible', model: state.probed.binding?.model, configured: true, toolCalling: true, latencyMs: 12 },
      });
    }
    if (pathname === '/api/config' && request.method() === 'PUT') {
      state.saved = request.postDataJSON();
      return route.fulfill({ json: { ok: true, config: state.saved, agents: state.body.agents, configured: true } });
    }
    if (pathname === '/api/config') return route.fulfill({ json: state.body });
    return route.fulfill({ json: { ok: false, error: `no stub for ${pathname}` } });
  });
}

async function open(page) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto('/');
  await page.waitForSelector('body[data-ready="1"]');
  return errors;
}

test('AI Providers tab lists every agent, edits a binding and tests it', async ({ page }) => {
  const state = { body: fixture() };
  await stubApi(page, state);
  const errors = await open(page);

  await page.getByTestId('tab-providers').click();
  await expect(page.getByTestId('ai-summary')).toHaveText('0/20 configured');
  await expect(page.locator('[data-scope^="agent:"]')).toHaveCount(20);
  await expect(page.getByTestId('ai-source')).toHaveText('example');

  const row = page.getByTestId('ai-row-aria');
  await row.locator('[data-k="provider"]').selectOption('anthropic');
  await row.locator('[data-k="model"]').fill('claude-opus-4-6');
  await expect(row.locator('[data-role="source"]')).toHaveText('edited');

  await page.getByTestId('test-aria').click();
  await expect(page.getByTestId('probe-aria')).toContainText('12 ms');
  await expect(page.getByTestId('probe-aria')).toContainText('tools ✓');
  expect(state.probed.agentId).toBe('aria');
  expect(state.probed.binding).toMatchObject({ provider: 'anthropic', model: 'claude-opus-4-6' });

  await page.getByTestId('ai-save').click();
  expect(state.saved.agents.aria).toMatchObject({ provider: 'anthropic', model: 'claude-opus-4-6' });
  expect(errors).toEqual([]);
});

test('unconfigured bindings keep Live AI disabled with an explanation', async ({ page }) => {
  await stubApi(page, { body: fixture() });
  await open(page);
  await expect(page.getByTestId('mode-live')).toBeDisabled();
  await expect(page.getByTestId('mode-note')).toContainText('no agent has a working key');
  await expect(page.getByTestId('mode-note')).toHaveAttribute('data-state', 'off');
});

test('org tree and agent card show the resolved model, and Live AI unlocks', async ({ page }) => {
  const configured = { provider: 'anthropic', model: 'claude-opus-4-6', label: 'anthropic/claude-opus-4-6', baseUrl: null, apiKeyEnv: 'ANTHROPIC_API_KEY', temperature: 0.3, keyHint: '…5f22', configured: true, source: 'agent' };
  await stubApi(page, { body: fixture({ aria: configured }) });
  await open(page);

  await expect(page.getByTestId('mode-live')).toBeEnabled();
  await page.getByTestId('tab-org').click();
  await expect(page.getByTestId('model-aria')).toHaveText('anthropic/claude-opus-4-6 ✓');
  await expect(page.getByTestId('model-pandu')).toHaveText('openai-compatible/gpt-4.1-mini ⚠');

  await page.getByTestId('org-aria').click();
  await expect(page.getByTestId('card-model')).toContainText('anthropic/claude-opus-4-6');
  await expect(page.getByTestId('card-model')).toContainText('key …5f22');
  await expect(page.getByTestId('card-model')).toContainText('via agent');

  // The agent card overlays the request controls; close it before continuing.
  await page.locator('#card-x').click();
  await page.getByTestId('mode-live').click();
  await expect(page.getByTestId('mode-note')).toContainText('simulated engine');

  // the simulated run is untouched by the provider layer
  await page.getByTestId('example-0').click();
  await page.getByTestId('submit-request').click();
  await page.getByTestId('btn-ff').click();
  await expect(page.locator('body')).toHaveAttribute('data-status', 'complete');
});

test('when the API is unavailable the tab is read-only and the simulation still runs', async ({ page }) => {
  // Simulate a dead API: the same-origin Next server is running, but /api answers HTML.
  await page.route('**/api/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><html></html>' }));
  const errors = await open(page);
  await expect(page.getByTestId('mode-live')).toBeDisabled();
  await expect(page.getByTestId('mode-note')).toContainText('not reachable');
  await expect(page.getByTestId('model-aria')).toHaveText('sim');

  await page.getByTestId('tab-providers').click();
  await expect(page.getByTestId('ai-notice')).toContainText('Read-only');

  await page.getByTestId('example-0').click();
  await page.getByTestId('submit-request').click();
  await page.getByTestId('btn-ff').click();
  await expect(page.locator('body')).toHaveAttribute('data-status', 'complete');
  expect(errors).toEqual([]);
});
