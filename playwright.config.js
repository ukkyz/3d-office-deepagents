import { defineConfig, devices } from '@playwright/test';
import { existsSync } from 'node:fs';

// Use the system Chrome when present (no browser download needed); otherwise Playwright's Chromium.
const chrome = process.env.CHROME_PATH || (existsSync('/usr/bin/google-chrome') ? '/usr/bin/google-chrome' : undefined);

export default defineConfig({
  testDir: './tests',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  // RUNS_UI_RESERVED is set by tests/runs-ui.spec.js so the production server
  // reads the same temporary run store the test seeded.
  webServer: {
    command: 'npm run start',
    port: 3000,
    reuseExistingServer: true,
    env: process.env.RUNS_UI_RESERVED ? { DEEPAGENTS_RUNS_DIR: process.env.RUNS_UI_RESERVED } : {},
  },
  use: {
    baseURL: 'http://localhost:3000',
    viewport: { width: 1440, height: 860 },
    trace: 'retain-on-failure',
    launchOptions: {
      executablePath: chrome,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'],
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 860 } } }],
});
