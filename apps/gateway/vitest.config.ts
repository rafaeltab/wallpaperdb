import { createRequire } from 'node:module';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
const output = 'dist/compiled/';
const searchTests = [`${output}test/search/**/*.integration.test.js`];
const instrumentationTests = [`${output}test/instrumentation/**/*.integration.test.js`];

export const configuration = {
  resolve: {
    // Mercurius loads GraphQL through CJS; use one class identity in tests.
    alias: { graphql: require.resolve('graphql') },
  },
  test: {
    name: 'gateway',
    environment: 'node',
    testTimeout: 60000,
    hookTimeout: 120000,
    pool: 'threads',
    fileParallelism: true,
    maxWorkers: 2,
    // Fixtures own mutable state; reuse loaded modules within each worker.
    isolate: false,
    projects: [
      {
        extends: true,
        test: {
          name: 'gateway-coverage-probe',
          include: ['dist/compiled/test/coverage-build-probe.js'],
        },
      },
      {
        extends: true,
        test: {
          name: 'gateway-unit',
          include: [
            `${output}test/**/*.unit.test.js`,
            `${output}src/**/*.unit.test.js`,
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'gateway-integration',
          include: [
            `${output}test/**/*.integration.test.js`,
            `${output}src/**/*.integration.test.js`,
          ],
          exclude: [...searchTests, ...instrumentationTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'gateway-search',
          include: searchTests,
          globalSetup: [`./${output}test/search-global-setup.js`],
        },
      },
      {
        extends: true,
        test: {
          name: 'gateway-instrumentation',
          include: instrumentationTests,
          // SDK shutdown closes exporters but leaves process-wide module patches installed.
          pool: 'forks',
          isolate: true,
        },
      },
    ],
    coverage: {
      enabled: true,
      provider: 'v8',
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      autoAttachSubprocess: true,
      allowExternal: true,
      exclude: ['**/*.test.*', '**/*.d.ts'],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
