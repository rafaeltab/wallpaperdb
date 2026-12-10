import type { ViteUserConfig } from 'vitest/config';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';

export const configuration = {
  test: {
    name: 'asset',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 60000, // 60 seconds for testcontainers
    hookTimeout: 60000,
    // Enable parallel test execution within files
    maxConcurrency: 5, // Run up to 5 tests in parallel per file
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
