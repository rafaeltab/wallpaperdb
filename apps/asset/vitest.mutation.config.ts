import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'asset-mutation-unit',
      include: ['test/**/*.test.ts'],
      tagsFilter: ['boundary/unit'],
      coverage: { enabled: false },
    },
  },
  { source: true }
);
