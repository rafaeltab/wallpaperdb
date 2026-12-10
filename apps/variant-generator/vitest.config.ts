import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';

const output = 'dist/compiled/';
// Projects differ only in worker budget; tags select tests (TESTING_GLOSSARY.md).
const containerTests = [`${output}test/containers/**/*.test.js`];

export const configuration = {
  test: {
    name: 'variant-generator',
    globals: true,
    environment: 'node',
    testTimeout: 120000,
    hookTimeout: 60000,
    maxConcurrency: 1,
    // Environment stubs, SDK patches and telemetry globals must remain isolated per file.
    isolate: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'variant-generator-parallel',
          include: [`${output}test/**/*.test.js`],
          exclude: containerTests,
          // Keep the two-worker setting validated in #351 for suites without containers (#359).
          maxWorkers: 2,
          fileParallelism: true,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'variant-generator-containers',
          include: containerTests,
          // Suites that start Testcontainers run serially.
          maxWorkers: 1,
          fileParallelism: false,
          // Different worker budgets require distinct group orders in Vitest 5.
          sequence: { groupOrder: 2 },
        },
      },
    ],
    coverage: {
      enabled: true,
      autoAttachSubprocess: true,
      provider: 'v8',
      allowExternal: true,
      include: [`${output}src/**/*.{js,mjs}`, ...compiledDependencySources],
      exclude: [`${output}src/**/*.test.js`],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration, { docker: true });
