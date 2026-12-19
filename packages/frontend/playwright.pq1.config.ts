import { defineConfig } from '@playwright/test';

const url = 'http://127.0.0.1:4197';

export default defineConfig({
  testDir: './e2e/pq1',
  testMatch: 'native.ts',
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 120_000,
  reporter: 'list',
  use: { baseURL: url, trace: 'off', video: 'off', screenshot: 'off' },
  webServer: {
    command: 'pnpm exec vite --host 127.0.0.1 --port 4197 --strictPort',
    url,
    reuseExistingServer: false,
  },
});
