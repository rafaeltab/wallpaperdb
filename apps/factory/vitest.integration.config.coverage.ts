import { compiledDependencySources, defineBaseConfig } from '@wallpaperdb/vitest-config';
import { configuration } from './vitest.config.ts';

const subprocessTests = [
  'composition',
  'planner-reconciliation',
  'planner-restart',
  'protocol-fixture',
  'questions-restart',
  'restart',
  'restack-provider-restart',
  'restack-restart',
  'sqlite',
].map((suite) => `dist/compiled/test/${suite}.integration.test.js`);

export default defineBaseConfig({
  ...configuration,
  test: {
    ...configuration.test,
    name: 'factory-integration',
    include: [],
    // Vitest remaps each project before merging. Keep native subprocess offsets
    // separate from the transforms that enable module mocks.
    projects: [
      {
        extends: true,
        test: {
          name: 'factory-integration',
          include: ['dist/compiled/test/**/*.integration.test.js'],
          exclude: subprocessTests,
        },
      },
      {
        extends: true,
        test: {
          name: 'factory-integration-subprocess',
          include: subprocessTests,
          experimental: { viteModuleRunner: false, nodeLoader: false },
        },
      },
    ],
    coverage: {
      ...configuration.test.coverage,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
    },
  },
});
