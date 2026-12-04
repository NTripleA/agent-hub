import { defineConfig } from '@playwright/test';

/**
 * Browser tests for the inbox (M2) and chats (M3), BUILD-PLAN.md section 7. They run against
 * services/hub-helper/test/e2e-server.ts: the real hub-helper HTTP code and
 * this app's static build, with CloudCLI replaced by a recording fake.
 * Uses the installed Google Chrome, so no browser download is needed.
 * Build first: `npm run build && npm run test:e2e`.
 */
const port = 3199;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 30_000,
  expect: { timeout: 7_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    channel: 'chrome',
    headless: true,
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 900 } }, testIgnore: /phone(-\w+)?\.spec/ },
    { name: 'phone', use: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 }, testMatch: /phone(-\w+)?\.spec/ },
  ],
  webServer: {
    command: 'node --import tsx test/e2e-server.ts',
    cwd: '../../services/hub-helper',
    url: `http://127.0.0.1:${port}/api/health`,
    env: { E2E_PORT: String(port), HUB_UI_DIR: `${import.meta.dirname}/out` },
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
