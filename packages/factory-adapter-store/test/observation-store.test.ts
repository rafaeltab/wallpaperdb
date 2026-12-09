import {
  observationStoreContract,
  reportingStoreContract,
} from '@wallpaperdb/factory-test-fixtures';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { sqliteObservations } from '../src/index.js';
import { githubRichFacts, initializeState, stateConnection } from '@wallpaperdb/factory-platform';
import { pullObservation } from '@wallpaperdb/factory-test-fixtures';
import { drivenAdapterIntegrationTests } from '@wallpaperdb/factory-test-fixtures';
it.each([
  { sequence: 'without begin()', begin: false },
  { sequence: 'after begin()', begin: true },
])(
  'retains a legacy pull during an issue-only refresh $sequence',
  drivenAdapterIntegrationTests,
  async ({ begin }) => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observe-legacy-'));
    try {
      const store = sqliteObservations(directory);
      const pull = pullObservation(42);
      await Effect.runPromise(
        store.refresh({
          startedAt: 10,
          observedAt: 20,
          facts: { issues: [], pullRequests: [pull] },
        })
      );
      // A pre-rich-format database has only the split issue and PR tables.
      stateConnection(directory, (db) => db.delete(githubRichFacts).run());
      const legacyPulls = (await Effect.runPromise(store.read())).facts?.pullRequests;
      expect(legacyPulls).toEqual([expect.objectContaining({ number: 42, head: pull.head })]);
      const generation = begin ? await Effect.runPromise(store.begin()) : undefined;
      await Effect.runPromise(
        store.refresh({
          startedAt: 30,
          observedAt: 40,
          generation,
          facts: { unobserved: 'pullRequests', issues: [], pullRequests: [] },
        })
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 40,
        facts: { pullRequests: legacyPulls },
        items: { 'pull:42': { observedAt: 20 } },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
it(
  'migrates observation tables and retains last complete facts and dates on failure across reopen',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observe-'));
    try {
      initializeState(directory);
      const store = sqliteObservations(directory);
      expect(await Effect.runPromise(store.read())).toEqual({});
      const facts = {
        issues: [
          {
            number: 1,
            url: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
            title: 'Full title',
            open: true,
            candidate: true,
            labels: ['ready-for-agent'],
            assignees: ['rafaeltab'],
            projectStatus: null,
            projectPriority: null,
            projectSize: null,
            commentCount: 2,
            blockers: [2],
            parents: [3],
            pullRequests: [],
          },
        ],
        pullRequests: [],
      };
      await Effect.runPromise(store.refresh({ startedAt: 10, observedAt: 20, facts }));
      await Effect.runPromise(
        store.refresh({ startedAt: 30, failedAt: 40, error: 'github-observations' })
      );
      expect(await Effect.runPromise(sqliteObservations(directory).read())).toMatchObject({
        startedAt: 30,
        observedAt: 20,
        failedAt: 40,
        error: 'github-observations',
        facts,
      });
      await Effect.runPromise(
        store.refresh({ startedAt: 50, observedAt: 60, facts: { issues: [], pullRequests: [] } })
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        observedAt: 60,
        error: undefined,
        facts: { issues: [], pullRequests: [] },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe('SQLite observation store contract', drivenAdapterIntegrationTests, () => {
  observationStoreContract('SQLite observations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observe-contract-'));
    initializeState(directory);
    return {
      store: sqliteObservations(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});

it(
  'reads a root intent retained after reader construction without a job runtime binding',
  drivenAdapterIntegrationTests,
  async () => {
    const { sqliteLocalSnapshot, fileStore, fileScheduleStore } = await import('../src/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'factory-local-snapshot-'));
    try {
      initializeState(directory);
      const reader = sqliteLocalSnapshot(directory);
      expect((await Effect.runPromise(reader.read())).entries).toEqual([]);
      const intent = {
        id: 'newly-retained',
        issue: 1,
        issueUrl: 'https://github.com/rafaeltab/wallpaperdb/issues/1',
        base: 'a'.repeat(40),
        context: '',
        branch: 'worker',
        createdAt: 1,
        expectedStage: 'implementation' as const,
      };
      expect(await Effect.runPromise(fileStore(directory).reserve(intent))).toBe(true);
      expect(
        await Effect.runPromise(
          fileScheduleStore(directory).save({
            revision: 0,
            concurrency: 1,
            allowance: 1,
            paused: true,
            admissions: [{ issue: 1, base: intent.base, context: '' }],
          })
        )
      ).toBe(true);
      expect(await Effect.runPromise(reader.read())).toMatchObject({
        state: { admissions: [{ issue: 1 }] },
        entries: [{ intent, control: { cancelled: false } }],
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'publishes completed scheduler facts at their observation time without refreshing GitHub metadata',
  drivenAdapterIntegrationTests,
  async () => {
    const { sqliteScheduleObservations } = await import('../src/index.js');
    const directory = await mkdtemp(join(tmpdir(), 'factory-schedule-observation-'));
    try {
      initializeState(directory);
      const store = sqliteObservations(directory);
      await Effect.runPromise(
        store.refresh({ startedAt: 10, failedAt: 20, error: 'github-offline' })
      );
      const publisher = sqliteScheduleObservations(directory, { now: () => Effect.succeed(30) });
      await Effect.runPromise(
        publisher.publish({
          state: { revision: 1, concurrency: 1, allowance: 1, paused: false, admissions: [] },
          jobs: [],
        })
      );
      expect(await Effect.runPromise(store.read())).toMatchObject({
        failedAt: 20,
        error: 'github-offline',
        observedAt: undefined,
        facts: undefined,
        jobs: [],
        jobsObservedAt: 30,
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

describe('SQLite reporting store contract', drivenAdapterIntegrationTests, () => {
  reportingStoreContract('SQLite observations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observe-contract-'));
    initializeState(directory);
    return {
      store: sqliteObservations(directory),
      close: () => rm(directory, { recursive: true, force: true }),
    };
  });
});

it(
  'retains item versions across reopen and rejects an older outstanding collection',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-item-restart-'));
    try {
      initializeState(directory);
      const first = sqliteObservations(directory);
      const older = await Effect.runPromise(first.begin());
      const newer = await Effect.runPromise(first.begin());
      await Effect.runPromise(
        first.publish(newer, [
          { kind: 'failure', key: 'issue:1', sequence: 1, at: 40, error: 'offline' },
        ])
      );
      const reopened = sqliteObservations(directory);
      expect(await Effect.runPromise(reopened.begin())).toBeGreaterThan(newer);
      await Effect.runPromise(
        reopened.publish(older, [
          { kind: 'failure', key: 'issue:1', sequence: 9, at: 50, error: 'old' },
        ])
      );
      expect(await Effect.runPromise(reopened.read())).toMatchObject({
        items: { 'issue:1': { generation: newer, error: 'offline', failedAt: 40 } },
      });
      expect(
        (await Effect.runPromise(reopened.read())).items?.['issue:1']?.observedAt
      ).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it(
  'retains reporting-owned job observations when bulk job updates arrive alongside untracked entries',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'factory-observe-jobs-'));
    try {
      initializeState(directory);
      const store = sqliteObservations(directory);
      const makeJob = (id: string, issue: number, elapsedMs: number) => ({
        kind: 'job' as const,
        intent: {
          id,
          issue,
          issueUrl: `https://github.com/rafaeltab/wallpaperdb/issues/${issue}`,
          base: 'a'.repeat(40),
          context: '',
          branch: `feat/${issue}`,
          createdAt: 1,
          expectedStage: 'implementation' as const,
        },
        execution: {
          kind: 'found' as const,
          threadId: `thread-${issue}`,
          status: 'running',
          worktree: `/tmp/wt-${issue}`,
          branch: `feat/${issue}`,
          model: 'codex',
        },
        elapsedMs,
      });
      const reportedFirst = makeJob('job-1', 101, 50);
      const generation = await Effect.runPromise(store.begin());
      await Effect.runPromise(
        store.publish(generation, [
          {
            kind: 'job',
            sequence: 1,
            at: 100,
            value: reportedFirst,
          },
        ])
      );
      const staleBulk = makeJob('job-1', 101, 999);
      const untracked = makeJob('job-2', 102, 20);
      const emptyEntry = { kind: 'empty' as const };
      await Effect.runPromise(store.jobs([staleBulk, untracked, emptyEntry], 200));
      const read = await Effect.runPromise(store.read());
      expect(read.jobsObservedAt).toBe(200);
      expect(read.jobs).toEqual([reportedFirst, untracked, emptyEntry]);

      // When a reporting-owned job is absent from bulk jobs, it is still retained.
      await Effect.runPromise(store.jobs([untracked], 210));
      const retained = await Effect.runPromise(store.read());
      expect(retained.jobs).toEqual([untracked, reportedFirst]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);
