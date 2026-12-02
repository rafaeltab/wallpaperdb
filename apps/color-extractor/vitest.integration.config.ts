import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig(
  {
    test: {
      name: 'color-extractor-integration',
      globals: true,
      environment: 'node',
      include: ['test/**/*.integration.test.ts'],
      testTimeout: 120000,
      hookTimeout: 60000,
      maxConcurrency: 1,
      maxWorkers: 5,
      isolate: true,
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
