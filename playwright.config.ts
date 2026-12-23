import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test',
  testMatch: '*.spec.ts',
  fullyParallel: true,
  timeout: 60_000,
  expect: { timeout: 20_000 }, // slicing the sample takes a while on a busy machine
  use: { baseURL: 'http://localhost:5189', acceptDownloads: true },
  webServer: { command: 'npx vite preview --port 5189 --strictPort', port: 5189 },
});
