import { existsSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename } from 'node:path';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';
import { BaseSequencer, type ResolvedConfig, type TestSpecification } from 'vitest/node';

// Package scripts select tests by TESTING_GLOSSARY.md tags rather than file names.
const availableCores = availableParallelism();
const integrationSelection = 'boundary/integration';
const longRunningFiles = new Set([
  'restack-restart.test.js',
  'restack-provider-restart.test.js',
  'retained-worktrees.test.js',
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

function coldRunEligible(config: ResolvedConfig, resultsPath: string | null, files: number) {
  return coldWorkerProfile(config) && uncachedQueueHasTail(resultsPath, files, config.maxWorkers);
}

function coldWorkerProfile(config: ResolvedConfig) {
  return config.maxWorkers === 6 && !hasRunFilters(config);
}

function hasRunFilters(config: ResolvedConfig) {
  const { watch, shard, changed, related, testNamePattern, tagsFilter, cliExclude } = config;
  return (
    [watch, shard, changed, related, testNamePattern].some(Boolean) ||
    otherSelection(tagsFilter) ||
    hasEntries(cliExclude)
  );
}

function hasEntries(selection: { readonly length: number } | undefined) {
  return Boolean(selection?.length);
}

// The integration selection still schedules the whole project; any other tag filter is partial.
function otherSelection(tags: readonly string[] | undefined) {
  return Boolean(tags?.some((tag) => tag !== integrationSelection));
}

function uncachedQueueHasTail(resultsPath: string | null, files: number, workers: number) {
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
    otherSelection(file.testTagsFilter)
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

export const configuration = {
  plugins: [
    {
      name: 'factory-cold-integration-queue',
      config({ test }) {
        // Opt in to the integration selection with --maxWorkers=6 on four cores.
        if (availableCores === 4 && explicitColdWorkers(test)) {
          return { test: { sequence: { sequencer: ColdIntegrationSequencer } } };
        }
      },
    },
  ],
  test: {
    name: 'factory',
    tags: [
      { name: 'flaky', description: 'Temporarily skipped while the linked flake is investigated' },
    ],
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    testTimeout: 60000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    // Adapter contracts also need CPU capacity for Git and protocol subprocesses.
    maxWorkers: Math.max(1, Math.min(5, Math.floor(availableParallelism() / 2))),
    coverage: {
      enabled: true,
      provider: 'v8',
      autoAttachSubprocess: true,
      allowExternal: true,
      include: ['dist/compiled/src/**/*.{js,mjs}', ...compiledDependencySources],
      exclude: ['dist/compiled/src/**/*.test.js'],
      reportsDirectory: './coverage/all',
    },
  },
} satisfies ViteUserConfig;

export default defineNativeConfig(configuration);
