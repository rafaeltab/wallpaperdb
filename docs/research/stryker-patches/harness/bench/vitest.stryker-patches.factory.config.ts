// Copied into apps/factory by factory-dry-run.mjs: compiled unit tests, no coverage provider.
// assets.unit.test.ts serves the built frontend from dist/, which the sandbox does not have.
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'factory-unit',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    exclude: ['dist/compiled/test/assets.unit.test.js'],
    coverage: { enabled: false },
  },
});
