import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig({
  test: {
    name: 'test-utils',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/tests/**/*.test.js'],
    testTimeout: 30000, // 60 seconds for testcontainers
    hookTimeout: 30000,
    maxConcurrency: 1,
    fileParallelism: true, // Disabled - with 80GB Docker memory, parallel execution should work
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['dist/compiled/src/**/*.js'],
      exclude: ['dist/compiled/src/**/*.test.js', 'src/**/*.d.ts', 'dist/compiled/tests/**/*.js'],
      reportsDirectory: './coverage/all',
    },
  },
});
