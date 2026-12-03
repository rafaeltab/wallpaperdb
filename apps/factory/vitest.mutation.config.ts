import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'factory-unit',
      include: ['test/**/*.unit.test.ts'],
      // The packaging test serves generated frontend files outside the mutation sandbox.
      exclude: [...configuration.test.exclude, 'test/assets-packaging.unit.test.ts'],
      coverage: { enabled: false },
    },
  },
  { source: true }
);
