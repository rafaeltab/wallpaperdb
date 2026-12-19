import { availableParallelism } from 'node:os';
import { basename, relative } from 'node:path';
import { compiledDependencySources, defineNativeConfig } from '@wallpaperdb/vitest-config';
import type { ViteUserConfig } from 'vitest/config';
import { BaseSequencer, type ResolvedConfig, type TestSpecification } from 'vitest/node';

// Package scripts select tests by TESTING_GLOSSARY.md tags rather than file names.
const integrationSelection = 'boundary/integration';
// Ordered slowest-first so cold runs start long serial integration files immediately
// instead of sorting small-but-slow composition/restart suites behind larger files.
const longRunningFiles = [
  'action-plan-composition.test.js',
  'v2-commands-composition.test.js',
  'restack-reconciliation.test.js',
  'composition.test.js',
  'restart.test.js',
  'v2-refresh-composition.test.js',
  'landed-prerequisites.test.js',
  'questions-restart.test.js',
];
const longRunningRank = new Map(longRunningFiles.map((file, index) => [file, index]));

class ColdIntegrationSequencer extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files);
    const config = this.ctx.config;
    if (!coldRunEligible(config, ordered.length)) return ordered;
    if (hasCachedIntegrationTimings(this.ctx, ordered)) return ordered;
    return (await isWholeProjectSuite(ordered)) ? prioritizeLongRunningFiles(ordered) : ordered;
  }
}

function coldRunEligible(config: ResolvedConfig, files: number) {
  return config.maxWorkers > 1 && !hasRunFilters(config) && files > config.maxWorkers;
}

// test:unit and test:integration share results.json; unit-only runs record duration 0 for
// integration-only files, so require positive cached durations on all tracked slow files.
function hasCachedIntegrationTimings(
  ctx: ColdIntegrationSequencer['ctx'],
  ordered: readonly TestSpecification[]
) {
  const root = ctx.config.root;
  const tracked = ordered.filter((file) => longRunningRank.has(basename(file.moduleId)));
  return (
    tracked.length > 0 &&
    tracked.every((file) => {
      const key = `${file.project.name}:${relative(root, file.moduleId)}`;
      return (ctx.cache.getFileTestResults(key)?.duration ?? 0) > 0;
    })
  );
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

function prioritizeLongRunningFiles(ordered: readonly TestSpecification[]) {
  const prioritized: TestSpecification[] = [];
  const remaining: TestSpecification[] = [];
  for (const file of ordered) {
    if (longRunningRank.has(basename(file.moduleId))) prioritized.push(file);
    else remaining.push(file);
  }
  prioritized.sort(
    (left, right) =>
      (longRunningRank.get(basename(left.moduleId)) ?? 0) -
      (longRunningRank.get(basename(right.moduleId)) ?? 0)
  );
  return [...prioritized, ...remaining];
}

export const configuration = {
  test: {
    name: 'factory',
    tags: [
      { name: 'flaky', description: 'Temporarily skipped while the linked flake is investigated' },
    ],
    globals: true,
    environment: 'node',
    include: ['dist/compiled/test/**/*.test.js'],
    setupFiles: ['@wallpaperdb/factory-test-fixtures/loopback-only'],
    testTimeout: 60000,
    hookTimeout: 60000,
    maxConcurrency: 5,
    // Use up to one worker per core (capped at 5) to keep CPU utilized across I/O-bound subprocesses.
    maxWorkers: Math.max(1, Math.min(5, availableParallelism())),
    sequence: { sequencer: ColdIntegrationSequencer },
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

export default defineNativeConfig(configuration, { exclusive: true });
