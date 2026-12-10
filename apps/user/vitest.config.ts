import type { ViteUserConfig } from 'vitest/config';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

export const configuration = {
  test: {
    name: 'user',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 60000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    maxWorkers: 5,
    coverage: {
      enabled: true,
      provider: 'v8',
      allowExternal: true,
      autoAttachSubprocess: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration, { docker: true });
