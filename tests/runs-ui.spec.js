// Browser smoke test for the operator console's Runs & Gates page.
// Seeds one paused run into DEEPAGENTS_RUNS_DIR before the Next server starts,
// then drives the gate decision through the UI.
import { test, expect, chromium } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { executeAgentRun } from '../lib/server/agents/runner.ts';

const RUNS = fs.mkdtempSync(path.join(os.tmpdir(), 'runs-ui-'));
process.env.DEEPAGENTS_RUNS_DIR = RUNS;
// The Next server reads this env var (see playwright.config.js `webServer.env`).
process.env.RUNS_UI_RESERVED = RUNS;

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
    return { generations: [{ text: 'ok', message: new AIMessage({ content: 'done' }) }] };
  }
}

// This sandbox may not have a Playwright browser available (downloads are
// restricted). The page is still covered by the API-level suite in
// tests/gates-artifacts.spec.js; skip here rather than fail on infrastructure.
const browserAvailable = (() => {
  try {
    return Boolean(chromium.executablePath()) && fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

test.describe('runs console', () => {
  test.skip(!browserAvailable, 'no Playwright browser is installed in this environment');

  test('lists runs, shows the pending gate and opens the artifact previews', async ({ page }) => {
    const started = await executeAgentRun({
      title: 'UI gate review app',
      runsRoot: RUNS,
      config: { default: { provider: 'openai', model: 'gpt-4o-mini' } },
      env: { OPENAI_API_KEY: 'sk-ui-secret-7788' },
      modelResolver: async () => new MockChatModel({}),
    });
    expect(started.awaitingGate.gateId).toBe('G1');

    await page.goto('/runs');
    await expect(page.getByRole('heading', { name: 'Delivery runs & gates' })).toBeVisible();
    await expect(page.getByTestId('runs-table')).toBeVisible();

    // The seeded run is selected (newest first) and shows its gate register.
    await expect(page.getByTestId('run-status')).toContainText('awaiting_approval');
    await expect(page.getByTestId('gate-card')).toContainText('Requirements Review');
    await expect(page.getByTestId('gate-register')).toContainText('G4');
    await expect(page.getByTestId('bundle-download')).toHaveAttribute('href', `/api/runs/${started.run.runId}/bundle`);

    // Artifact tabs render the rendered playbook sources.
    await expect(page.getByTestId('artifact-list')).toContainText('requirements.json');
    await page.getByTestId('artifact-tab-feature').click();
    await expect(page.getByTestId('artifact-preview')).toContainText('Feature: US-01');
    await page.getByTestId('artifact-tab-spec').click();
    await expect(page.getByTestId('artifact-preview')).toContainText("@playwright/test");

    // Approving through the UI resumes the run to G2.
    await page.getByTestId('gate-reviewer').fill('ui.operator');
    await page.getByTestId('gate-note').fill('approved in the console');
    await page.getByTestId('gate-approve').click();
    await expect(page.getByTestId('gate-row-G1')).toContainText('approved');
    await expect(page.getByTestId('gate-card')).toContainText('Design Review');
    await expect(page.getByTestId('gate-row-G2')).toContainText('awaiting_approval');
    await expect(page.getByTestId('gate-register')).toContainText('ui.operator');

    // The bundle endpoint serves a ZIP to the browser.
    const response = await page.request.get(`/api/runs/${started.run.runId}/bundle`);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('application/zip');
  });
});
