import { defineWebConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

export default defineWebConfig({
  ...configuration,
  test: {
    ...configuration.test,
    coverage: { enabled: false },
    projects: [
      {
        extends: true,
        test: {
          name: 'web-mutation-node',
          environment: 'node',
          include: ['test/**/*.test.ts', 'test/**/*.test.tsx', 'src/**/*.test.ts'],
          exclude: ['test/**/*.dom.test.ts', 'test/**/*.dom.test.tsx'],
          tagsFilter: ['boundary/unit'],
          retry: 0,
          maxWorkers: 1,
          maxConcurrency: 1,
        },
      },
    ],
  },
});
