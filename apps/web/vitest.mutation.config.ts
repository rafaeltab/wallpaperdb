import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import base from './vitest.config.ts';

export default defineNativeConfig(
  {
    ...base,
    test: {
      ...base.test,
      projects: [
        {
          extends: true,
          test: {
            name: 'web-mutation-node',
            environment: 'node',
            include: ['test/**/*.test.ts', 'test/**/*.test.tsx', 'src/**/*.test.ts'],
            exclude: ['test/**/*.dom.test.ts', 'test/**/*.dom.test.tsx'],
            retry: 0,
            maxWorkers: 1,
            maxConcurrency: 1,
          },
        },
      ],
    },
  },
  { source: true }
);
