import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'factory-unit',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    coverage: {
      ...configuration.test.coverage,
      reportsDirectory: './coverage/unit',
    },
  },
});
