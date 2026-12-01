import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';

export default defineBaseConfig({
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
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
          include: ['dist/compiled/test/**/*.runtime.integration.test.js'],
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
          include: ['dist/compiled/test/**/*.integration.test.js'],
          exclude: ['dist/compiled/test/**/*.runtime.integration.test.js'],
          // Different worker budgets require distinct group orders in Vitest 5.
          sequence: { groupOrder: 2 },
        },
      },
    ],
    coverage: {
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/integration',
    },
  },
});
