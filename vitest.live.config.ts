import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

// Opt-in: runs tests that make real, billable model calls. Requires WT_LIVE_TESTS=1.
export default defineConfig({
  resolve: { alias: { '@shared': `${root}shared`, '@server': `${root}server` } },
  test: { include: ['tests/live/**/*.test.ts'], testTimeout: 180_000, pool: 'forks' },
});
