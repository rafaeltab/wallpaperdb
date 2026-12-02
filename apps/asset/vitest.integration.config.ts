import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'asset-integration',
    include: ['dist/compiled/test/**/*.integration.test.js'],
    coverage: { ...configuration.test.coverage, reportsDirectory: './coverage/integration' },
  },
});
