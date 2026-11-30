import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { defaults } from '@wallpaperdb/vitest-config/defaults';
import { defineConfig, mergeConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { configuration } from './vitest.config.ts';

const availableCores = availableParallelism();
const longRunningFiles = new Set([
  'restack-restart.integration.test.ts',
  'restack-provider-restart.integration.test.ts',
  'retained-worktrees.integration.test.ts',
]);

class ColdIntegrationSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files);
    const { maxWorkers, watch, shard, changed, related, testNamePattern, tagsFilter, cliExclude } =
      this.ctx.config;
    const resultsPath = this.ctx.cache.results.getCachePath();
    if (
      maxWorkers !== 6 ||
      watch ||
      shard ||
      changed ||
      related ||
      testNamePattern ||
      tagsFilter?.length ||
      cliExclude?.length ||
      (resultsPath && existsSync(resultsPath)) ||
      ordered.length <= maxWorkers
    ) {
      return ordered;
    }

    const [first] = ordered;
    const { testFiles } = await first.project.globTestFiles();
    const fullSuite = new Set(testFiles);
    if (
      ordered.length !== fullSuite.size ||
      ordered.some(
        (file) =>
          file.project !== first.project ||
          file.testLines?.length ||
          file.testIds?.length ||
          file.testNamePattern ||
          file.testTagsFilter?.length ||
          !fullSuite.delete(file.moduleId)
      )
    ) {
      return ordered;
    }

    // Let the largest files start first, then overlap the long restart fixtures.
    const initial = ordered.slice(0, maxWorkers);
    const tail = ordered.slice(maxWorkers);
    const startsEarly = (file: TestSpecification) => longRunningFiles.has(basename(file.moduleId));
    return [...initial, ...tail.filter(startsEarly), ...tail.filter((file) => !startsEarly(file))];
  }
}

const integrationConfig = defineConfig({
  ...configuration,
  plugins: [
    {
      name: 'factory-cold-integration-queue',
      config({ test }) {
        // Vitest merges explicit CLI and programmatic options in its earlier config hook.
        if (availableCores === 4 && test?.sequence === undefined) {
          return { test: { sequence: { sequencer: ColdIntegrationSequencer } } };
        }
      },
    },
  ],
  test: {
    ...configuration.test,
    // Extra workers on four cores overlap Git and provider I/O.
    maxWorkers: availableCores === 4 ? 6 : Math.min(5, availableCores),
    name: 'factory-integration',
    include: ['test/**/*.integration.test.ts'],
  },
});

export default mergeConfig(defaults, integrationConfig);
