import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';

export default defineBaseConfig({
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    name: 'variant-generator',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.unit.test.js'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 1,
    // Keep the two-worker setting validated in #351 for the fast selection (#359).
    maxWorkers: 2,
    fileParallelism: true,
    // Environment stubs must remain isolated per file.
    isolate: true,
    coverage: {
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/unit',
    },
  },
});
