import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig(
  {
    test: {
      name: 'color-extractor',
      globals: true,
      environment: 'node',
      include: ['test/**/*.test.ts'],
      exclude: ['test/**/*.integration.test.ts'],
      testTimeout: 120000,
      hookTimeout: 60000,
      maxConcurrency: 5,
      maxWorkers: 1,
      isolate: false,
      coverage: {
        provider: 'v8',
        include: ['src/**/*.ts', 'src/**/*.mts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
        reportsDirectory: './coverage/unit',
      },
    },
  },
  { source: true }
);
