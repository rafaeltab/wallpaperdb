import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'factory-unit',
      include: ['test/**/*.unit.test.ts'],
      coverage: { enabled: false },
    },
  },
  { source: true }
);
