import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests: every test/**/*.test.ts (core and the webview's model); patterns are relative to `dir`.
// Playwright *.spec.ts (test/webview) and the mocha suite in test/extension run elsewhere.
export default defineConfig({
  test: { dir: 'test', include: ['**/*.test.ts'], exclude: [...configDefaults.exclude, 'extension/**'] },
});
