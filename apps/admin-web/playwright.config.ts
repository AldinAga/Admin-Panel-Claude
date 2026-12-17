import { defineConfig, devices } from '@playwright/test';
import { E2E_PORTS } from './e2e/ports';

/**
 * End-to-end suite: the real admin-api, admin-worker and admin-web (built,
 * started by e2e/setup.ts) against a dedicated `_test` PostgreSQL database.
 * Run only through `pnpm test:e2e`; Vitest excludes the e2e directory.
 */
export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.spec\.ts$/,
  globalSetup: './e2e/setup.ts',
  // One operator flow over one shared database: the steps depend on each other, so nothing runs in parallel.
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // The flow waits for fresh TOTP steps (up to ~30 s) and for the outbox worker; the default 30 s is too tight.
  timeout: 240_000,
  expect: { timeout: 15_000 },
  // CI also writes the HTML report that the e2e job uploads when the suite fails.
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    baseURL: `http://localhost:${E2E_PORTS.web}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
});
