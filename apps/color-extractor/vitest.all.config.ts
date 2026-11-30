import { defineBaseConfig } from '@wallpaperdb/vitest-config';

export default defineBaseConfig({
  test: {
    name: 'color-extractor-all',
    globals: true,
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    isolate: true,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'src/**/*.mts'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
      reportsDirectory: './coverage',
    },
  },
});
