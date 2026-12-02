import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.js';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,

    include: ['dist/test/**/*.test.js'],
    coverage: {
      ...configuration.test.coverage,
      include: ['dist/src/**/*.js', ...configuration.test.coverage.include],
      excludeAfterRemap: true,
    },
  },
});
