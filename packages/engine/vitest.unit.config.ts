import { configDefaults, defineConfig, mergeConfig } from 'vitest/config';
import base from './vitest.config.js';

// `pnpm test:unit`: every test file except those that drive Chromium (they fail without a browser), in well under a
// minute. A test that opens a browser is named <name>.browser.test.ts.
export default mergeConfig(base, defineConfig({ test: { exclude: [...configDefaults.exclude, 'test/**/*.browser.test.ts'] } }));
