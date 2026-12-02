import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...configuration,
    test: {
      ...configuration.test,
      name: 'factory-unit',
      include: ['test/**/*.unit.test.ts'],
      coverage: {
        ...configuration.test.coverage,
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
        reportsDirectory: './coverage/unit',
      },
    },
  },
  { source: true }
);
