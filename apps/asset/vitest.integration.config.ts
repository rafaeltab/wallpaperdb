import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'asset-integration',
      include: ['test/**/*.integration.test.ts'],
    },
  },
  { source: true }
);
