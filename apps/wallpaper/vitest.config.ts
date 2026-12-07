import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

// Package scripts select unit and integration tests by TESTING_GLOSSARY.md tags.
export default defineNativeConfig({
  test: {
    name: 'wallpaper',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 30000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    maxWorkers: 5,
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/all',
    },
  },
});
