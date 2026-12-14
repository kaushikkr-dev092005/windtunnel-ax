import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/browser',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.WT_BASE_URL ?? 'http://localhost:5173',
    viewport: { width: 1440, height: 900 },
    actionTimeout: 30_000,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  // Starts the real dev server (Vite + in-process API + Netlify Database emulation) unless one is already running.
  webServer: process.env.WT_BASE_URL
    ? undefined
    : { command: 'node node_modules/vite/bin/vite.js --strictPort', url: 'http://localhost:5173', reuseExistingServer: true, timeout: 120_000 },
});
