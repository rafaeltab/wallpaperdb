import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { defineNativeConfig } from '@wallpaperdb/vitest-config';
import { defineConfig } from 'vitest/config';
import { BaseSequencer, type ResolvedConfig, type TestSpecification } from 'vitest/node';
import { configuration } from './vitest.config.ts';

const availableCores = availableParallelism();
const longRunningFiles = new Set([
  'restack-restart.integration.test.js',
  'restack-provider-restart.integration.test.js',
  'retained-worktrees.integration.test.js',
]);

class ColdIntegrationSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files);
    const config = this.ctx.config;
    const resultsPath = this.ctx.cache.results.getCachePath();
    if (!coldRunEligible(config, resultsPath, ordered.length)) return ordered;
    return (await isWholeProjectSuite(ordered))
      ? prioritizeRestartFixtures(ordered, config.maxWorkers)
      : ordered;
  }
}

function coldRunEligible(config: ResolvedConfig, resultsPath: string | undefined, files: number) {
  return coldWorkerProfile(config) && uncachedQueueHasTail(resultsPath, files, config.maxWorkers);
}

function coldWorkerProfile(config: ResolvedConfig) {
  return config.maxWorkers === 6 && !hasRunFilters(config);
}

function hasRunFilters(config: ResolvedConfig) {
  const { watch, shard, changed, related, testNamePattern, tagsFilter, cliExclude } = config;
  return (
    [watch, shard, changed, related, testNamePattern].some(Boolean) ||
    [tagsFilter, cliExclude].some(hasEntries)
  );
}

function hasEntries(selection: { readonly length: number } | undefined) {
  return Boolean(selection?.length);
}

function uncachedQueueHasTail(resultsPath: string | undefined, files: number, workers: number) {
  return !(resultsPath && existsSync(resultsPath)) && files > workers;
}

async function isWholeProjectSuite(ordered: readonly TestSpecification[]) {
  const [{ project }] = ordered;
  const { testFiles } = await project.globTestFiles();
  const fullSuite = new Set(testFiles);
  return (
    ordered.length === fullSuite.size &&
    ordered.every(
      (file) => file.project === project && !hasSpecFilters(file) && fullSuite.delete(file.moduleId)
    )
  );
}

function hasSpecFilters(file: TestSpecification) {
  return (
    [file.testLines, file.testIds].some(hasEntries) ||
    Boolean(file.testNamePattern) ||
    hasEntries(file.testTagsFilter)
  );
}

function prioritizeRestartFixtures(ordered: readonly TestSpecification[], workers: number) {
  // Let the largest files start first, then overlap the long restart fixtures.
  const initial = ordered.slice(0, workers);
  const tail = ordered.slice(workers);
  const startsEarly = (file: TestSpecification) => longRunningFiles.has(basename(file.moduleId));
  return [...initial, ...tail.filter(startsEarly), ...tail.filter((file) => !startsEarly(file))];
}

function explicitColdWorkers(
  test: { maxWorkers?: number | string; sequence?: unknown } | undefined
) {
  return test?.maxWorkers === 6 && test.sequence === undefined;
}

export default defineNativeConfig(
  defineConfig({
    ...configuration,
    plugins: [
      {
        name: 'factory-cold-integration-queue',
        config({ test }) {
          // Opt in with --maxWorkers=6 on four cores.
          if (availableCores === 4 && explicitColdWorkers(test)) {
            return { test: { sequence: { sequencer: ColdIntegrationSequencer } } };
          }
        },
      },
    ],
    test: {
      ...configuration.test,
      name: 'factory-integration',
      include: ['dist/compiled/test/**/*.integration.test.js'],
      coverage: { ...configuration.test.coverage, reportsDirectory: './coverage/integration' },
    },
  })
);
