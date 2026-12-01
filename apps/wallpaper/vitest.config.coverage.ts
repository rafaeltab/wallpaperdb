import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';

export default defineBaseConfig({
  test: {
    experimental: { viteModuleRunner: false, nodeLoader: false },
    name: 'wallpaper',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    exclude: ['dist/compiled/test/**/*.integration.test.js'],
    testTimeout: 30000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    maxWorkers: 5,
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
