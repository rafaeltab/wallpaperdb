import { defineNativeConfig } from '@wallpaperdb/vitest-config';

// Package scripts select unit and integration tests by glossary tag (TESTING_GLOSSARY.md).
export default defineNativeConfig({
  test: {
    name: 'github-tester',
    globals: true,
    environment: 'node',
    include: ['dist/test/**/*.test.js'],
    setupFiles: ['dist/test/helpers/loopback-only.js'],
    testTimeout: 10000,
    hookTimeout: 10000,
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: 'v8',
      include: ['dist/src/**/*.js'],
      exclude: ['dist/src/**/*.test.js', 'dist/test/**/*.js'],
      reportsDirectory: './coverage/all',
    },
  },
});
