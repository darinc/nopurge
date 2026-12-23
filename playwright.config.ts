import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  timeout: 30_000,
  use: { baseURL: 'http://localhost:5189', acceptDownloads: true },
  webServer: { command: 'npx vite preview --port 5189 --strictPort', port: 5189 },
});
