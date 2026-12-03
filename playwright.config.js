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
  webServer: { command: 'node serve.mjs', port: 4173, reuseExistingServer: true },
  use: {
    baseURL: 'http://localhost:4173',
    viewport: { width: 1440, height: 860 },
    trace: 'retain-on-failure',
    launchOptions: {
      executablePath: chrome,
      args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'],
    },
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'], viewport: { width: 1440, height: 860 } } }],
});
