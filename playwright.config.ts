import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'test/webview',
  testMatch: '*.spec.ts',
  use: { browserName: 'chromium' },
});
