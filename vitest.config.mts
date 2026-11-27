import { configDefaults, defineConfig } from 'vitest/config';

// Unit tests: every src/**/*.test.ts (core and the webview's model); patterns are relative to `dir`.
// Playwright *.spec.ts and the mocha suites in src/test run elsewhere.
export default defineConfig({
  test: { dir: 'src', include: ['**/*.test.ts'], exclude: [...configDefaults.exclude, 'test/**'] },
});
