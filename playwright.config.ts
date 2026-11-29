import fs from 'node:fs';
import { defineConfig } from '@playwright/test';

const containerChromium = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45_000,
  use: {
    baseURL: 'http://127.0.0.1:3000',
    headless: true,
    launchOptions: fs.existsSync(containerChromium)
      ? { executablePath: containerChromium }
      : undefined,
  },
});
