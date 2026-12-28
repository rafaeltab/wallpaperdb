import { createRequire } from 'node:module';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import type {} from './test/shared-servers.js';

const require = createRequire(import.meta.url);
const output = 'dist/compiled/';
// Projects differ only in execution configuration; tags select tests (TESTING_GLOSSARY.md).
const instrumentationTests = [`${output}test/instrumentation/**/*.test.js`];

/**
 * Runs shared-OpenSearch tests last and warms OpenSearch once selected integration runs include
 * them, so non-search tests run while the container boots and focused non-search runs skip Docker.
 */
class SearchTestsLast extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const sorted = await super.sort(files);
    const searches = ({ moduleId }: TestSpecification) => moduleId.includes('/test/search/');
    const searchFiles = sorted.filter(searches);
    const { tagsFilter, testNamePattern } = this.ctx.config;
    const integrationOnly =
      tagsFilter?.length === 1 && tagsFilter[0] === 'boundary/integration' && !testNamePattern;
    if (integrationOnly && searchFiles.length > 0) {
      const servers = searchFiles[0]?.project.getProvidedContext().gatewaySharedServers;
      if (servers) await fetch(`${servers}/opensearch?warm=1`).catch(() => {});
    }
    return [...sorted.filter((file) => !searches(file)), ...searchFiles];
  }
}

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
    sequence: { sequencer: SearchTestsLast },
    projects: [
      {
        extends: true,
        test: {
          name: 'gateway-node',
          include: [`${output}test/**/*.test.js`, `${output}src/**/*.test.js`],
          exclude: instrumentationTests,
          globalSetup: [`./${output}test/shared-servers-global-setup.js`],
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

export default defineNativeConfig(configuration, { docker: true });
