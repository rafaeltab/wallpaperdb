import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

export default defineNativeConfig({
  test: {
    name: 'variant-generator-all',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 1,
    maxWorkers: 1,
    fileParallelism: false,
    coverage: {
      enabled: true,
      provider: 'v8',
      allowExternal: true,
      autoAttachSubprocess: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/**/*.d.mts'],
      reportsDirectory: './coverage/all',
    },
  },
});
