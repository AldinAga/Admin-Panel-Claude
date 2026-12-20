import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';

// Pin the zone for every worker BEFORE vitest spawns them. Assigning process.env.TZ from inside a test
// is not portable: on Windows it re-reads the zone, but on Linux the worker thread only changes its own
// copy of the environment, V8/ICU keep the zone the process started with (UTC in a container), and a
// local-date test then passes or fails by machine. A non-UTC zone also keeps the suite honest about
// local-vs-UTC date bugs that a UTC-only runner can never show.
process.env.TZ = 'Europe/Belgrade';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': resolve(__dirname, './'), 'server-only': resolve(__dirname, './test/server-only.ts') },
  },
  test: {
    environment: 'jsdom',
    // Globals let Testing Library register its automatic cleanup between tests.
    globals: true,
    setupFiles: ['./test/setup.ts'],
    include: ['**/*.test.{ts,tsx}'],
    exclude: ['node_modules', '.next', 'e2e'],
  },
});
