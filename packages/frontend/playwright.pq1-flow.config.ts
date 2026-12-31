import { defineConfig } from '@playwright/test';

const { PQ1_BROWSER_A: executablePath } = process.env;
const baseURL = 'http://localhost:8798';
const workerURL = 'http://127.0.0.1:8798/api/crypto_policy';
export default defineConfig({
  testDir: './e2e/pq1',
  testMatch: 'flow.ts',
  forbidOnly: true,
  workers: 1,
  retries: 0,
  timeout: 180_000,
  reporter: 'list',
  use: {
    baseURL,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: [
    {
      command:
        'cd ../backend && pnpm exec wrangler dev --local --config ../frontend/e2e/pq1/wrangler.toml --upstream-protocol http --ip 127.0.0.1 --port 8798 --persist-to .wrangler/state/pq1-flow --env-file "$PWD/.env.e2e.realtime" --var APP_ENV:test --var RP_ID:localhost --var RP_ORIGIN:http://localhost:8798 --log-level warn --show-interactive-dev-session=false',
      url: workerURL,
      timeout: 120_000,
      reuseExistingServer: false,
    },
    {
      command: 'pnpm exec vite --host localhost --port 4198 --strictPort',
      url: 'http://localhost:4198',
      reuseExistingServer: false,
    },
  ],
});
