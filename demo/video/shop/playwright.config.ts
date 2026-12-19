import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  workers: 1,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:4173', headless: true, viewport: { width: 860, height: 414 }, deviceScaleFactor: 2 },
});
