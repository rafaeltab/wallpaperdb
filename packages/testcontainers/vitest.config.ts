import { defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig({
  test: {
    name: 'testcontainers',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 60000, // 60 seconds for testcontainers
    hookTimeout: 60000,
    maxConcurrency: 30,
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['dist/compiled/src/**/*.js'],
      exclude: ['dist/compiled/src/**/*.test.js', 'src/**/*.d.ts', 'dist/compiled/test/**/*.js'],
      reportsDirectory: './coverage/all',
    },
  },
});
