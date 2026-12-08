import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  resolve: { alias: { '@shared': `${root}shared`, '@server': `${root}server` } },
  test: {
    include: ['tests/**/*.test.ts'],
    exclude: ['tests/live/**'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    pool: 'forks',
  },
});
