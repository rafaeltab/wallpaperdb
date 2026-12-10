import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';

// One project; package scripts select tests by glossary tag (TESTING_GLOSSARY.md).
export const configuration = {
  test: {
    name: 'color-extractor',
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    isolate: true,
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
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration, { docker: true });
