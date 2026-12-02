import { createRequire } from 'node:module';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';

const require = createRequire(import.meta.url);
export function gatewayConfig(compiled: boolean): ViteUserConfig {
  const output = compiled ? 'dist/compiled/' : '';
  const extension = compiled ? 'js' : 'ts';
  const searchTests = [`${output}test/search/**/*.integration.test.${extension}`];
  const instrumentationTests = [`${output}test/instrumentation/**/*.integration.test.${extension}`];

  return {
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
        ...(compiled
          ? [
              {
                extends: true as const,
                test: {
                  name: 'gateway-coverage-probe',
                  include: ['dist/compiled/test/coverage-build-probe.js'],
                },
              },
            ]
          : []),
        {
          extends: true,
          test: {
            name: 'gateway-unit',
            include: [
              `${output}test/**/*.unit.test.${extension}`,
              `${output}src/**/*.unit.test.${extension}`,
            ],
          },
        },
        {
          extends: true,
          test: {
            name: 'gateway-integration',
            include: [
              `${output}test/**/*.integration.test.${extension}`,
              `${output}src/**/*.integration.test.${extension}`,
            ],
            exclude: [...searchTests, ...instrumentationTests],
          },
        },
        {
          extends: true,
          test: {
            name: 'gateway-search',
            include: searchTests,
            globalSetup: [`./${output}test/search-global-setup.${extension}`],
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
        provider: 'v8',
        include: compiled
          ? ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources]
          : ['src/**/*.{ts,mts}'],
        ...(compiled && { autoAttachSubprocess: true, allowExternal: true }),
        exclude: ['**/*.test.*', '**/*.d.ts'],
        reportsDirectory: './coverage/integration',
      },
    },
  };
}

export default defineNativeConfig(gatewayConfig(false), { source: true });
