import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration as base } from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...base,
    test: {
      ...base.test,
      coverage: { enabled: false },
      maxWorkers: 1,
      maxConcurrency: 1,
      retry: 0,
      isolate: true,
      projects: [
        {
          extends: true,
          test: {
            name: 'mutation-unit',
            include: ['test/**/*.unit.test.ts', 'src/**/*.unit.test.ts'],
          },
        },
      ],
    },
  },
  { source: true }
);
