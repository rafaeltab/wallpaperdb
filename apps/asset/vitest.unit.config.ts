import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'asset-unit',
      include: ['test/**/*.unit.test.ts'],
      coverage: {
        ...configuration.test.coverage,
        reportsDirectory: './coverage/unit',
      },
    },
  },
  { source: true }
);
