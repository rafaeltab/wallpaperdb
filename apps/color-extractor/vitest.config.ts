import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig({
  test: {
    name: 'color-extractor',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    exclude: ['dist/compiled/test/**/*.integration.test.js'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    maxWorkers: 1,
    isolate: false,
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/unit',
    },
  },
});
