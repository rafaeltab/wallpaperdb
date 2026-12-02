import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';

export default defineBaseConfig({
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    name: 'color-extractor-integration',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.integration.test.js'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 1,
    maxWorkers: 5,
    isolate: true,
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
