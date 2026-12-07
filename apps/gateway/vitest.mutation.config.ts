import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { configuration as base } from './vitest.config.js';

// Bounded driven-adapter pilot. These tests call the instrumented adapter in this
// process and use real Redis; subprocess and search suites need separate pilots.
export default defineNativeConfig(
  {
    ...base,
    test: {
      ...base.test,
      coverage: { enabled: false },
      setupFiles: ['./test/mutation-redis-setup.ts'],
      retry: 0,
      maxWorkers: 1,
      maxConcurrency: 1,
      projects: [
        {
          extends: true,
          test: {
            name: 'gateway-mutation-redis',
            include: ['test/redis.test.ts'],
          },
        },
      ],
    },
  },
  { source: true, testTags: true }
);
