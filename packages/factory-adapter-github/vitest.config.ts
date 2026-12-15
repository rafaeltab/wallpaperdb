import { defineNativeConfig } from '@wallpaperdb/vitest-config';

// Package scripts select unit and integration tests by glossary tag (TESTING_GLOSSARY.md).
export default defineNativeConfig({
  test: {
    name: 'factory-adapter-github',
    globals: true,
    environment: 'node',
    include: ['dist/test/**/*.test.js'],
    setupFiles: ['@wallpaperdb/factory-test-fixtures/loopback-only'],
    testTimeout: 30000,
    hookTimeout: 30000,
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
