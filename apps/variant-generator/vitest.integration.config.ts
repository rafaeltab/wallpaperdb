import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig(
  {
    test: {
      globals: true,
      environment: 'node',
      testTimeout: 120000,
      hookTimeout: 60000,
      maxConcurrency: 1,
      maxWorkers: 1,
      fileParallelism: false,
      isolate: true,
      projects: [
        {
          extends: true,
          test: {
            name: 'variant-generator-runtime',
            include: ['test/**/*.runtime.integration.test.ts'],
            // Retain the isolated two-worker execution validated before partitioning.
            maxWorkers: 2,
            fileParallelism: true,
            sequence: { groupOrder: 1 },
          },
        },
        {
          extends: true,
          test: {
            name: 'variant-generator-integration',
            include: ['test/**/*.integration.test.ts'],
            exclude: ['test/**/*.runtime.integration.test.ts'],
            // Different worker budgets require distinct group orders in Vitest 5.
            sequence: { groupOrder: 2 },
          },
        },
      ],
      coverage: {
        provider: 'v8',
        include: ['src/**/*.ts', 'src/**/*.mts'],
        exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
        reportsDirectory: './coverage/integration',
      },
    },
  },
  { source: true }
);
