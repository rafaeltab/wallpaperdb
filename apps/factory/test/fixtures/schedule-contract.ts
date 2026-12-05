import { Effect, Deferred, Option } from 'effect';
import { expect } from 'vitest';
import { Unavailable } from '../../src/capabilities/job/index.js';
import type { ScheduleState, ScheduleStore } from '../../src/capabilities/plan/index.js';
export async function scheduleContract(store: ScheduleStore, reopen: () => ScheduleStore) {
  expect(await Effect.runPromise(store.read())).toEqual({
    revision: -1,
    concurrency: 1,
    allowance: 1,
    paused: false,
    admissions: [],
  });
  const rebase = {
    branch: 'factory/published-action',
    previousTarget: 'old-base',
    target: 'main',
    expectedHead: 'b'.repeat(40),
    onto: 'c'.repeat(40),
    boundary: 'a'.repeat(40),
    checks: [{ name: 'Build, Lint, and Test', state: 'passed' as const }],
  };
  const rebaseAction = {
    id: 'rebase-action',
    kind: 'rebase' as const,
    reason: 'Move existing PR',
    dependsOn: ['published-action'],
    topic: { kind: 'action' as const, id: 'published-action' },
    destination: { kind: 'branch' as const, branch: rebase.target },
  };
  const first: ScheduleState = {
    revision: 0,
    concurrency: -1,
    allowance: 3,
    paused: true,
    resuming: [{ issue: 1, index: 0, questionId: 'q', run: { id: 'run-1', ordinal: 1 } }],
    admissions: [
      { issue: 1, actionId: 'published-action', base: 'a'.repeat(40), context: 'Approved scope' },
      {
        issue: 6,
        actionId: 'running-action',
        base: 'b'.repeat(40),
        basePullRequest: 102,
        prBase: 'factory/published-action',
        context: '',
      },
    ],
    actions: [
      {
        action: {
          id: 'published-action',
          kind: 'implement',
          issue: 1,
          reason: 'Approved scope',
          base: { kind: 'main' },
          dependsOn: [],
        },
        state: 'published',
        result: {
          kind: 'published-pr',
          pr: 102,
          head: 'b'.repeat(40),
          url: 'https://github.com/rafaeltab/wallpaperdb/pull/102',
        },
      },
      {
        action: {
          id: 'queued-action',
          kind: 'implement',
          issue: 7,
          reason: 'Capacity needed',
          base: { kind: 'main' },
          dependsOn: [],
        },
        state: 'queued',
      },
      {
        action: {
          id: 'running-action',
          kind: 'implement',
          issue: 6,
          reason: 'Independent work',
          base: { kind: 'pr', issue: 1, pr: 102, head: 'b'.repeat(40) },
          dependsOn: [],
        },
        state: 'running',
      },
      {
        action: rebaseAction,
        state: 'running',
        progress: { phase: 'replayed', comparison: rebase, head: 'd'.repeat(40) },
      },
    ],
    cycle: {
      requestId: 'retained-cycle',
      startedAt: 1,
      concurrency: -1,
      allowance: 3,
      selected: [{ issue: 2, reason: 'Verified code', includeCodeFromIssues: [1] }],
      scope: 'authorized requirements',
      bases: [{ issue: 2, base: 'a'.repeat(40) }],
    },
    recovering: [4],
    released: [
      {
        jobId: 'abandoned',
        admission: { issue: 5, generation: 0, base: 'a'.repeat(40), context: 'Retained decisions' },
      },
    ],
  };
  const competing = await Promise.all([
    Effect.runPromise(store.save(first)),
    Effect.runPromise(reopen().save({ ...first, concurrency: 2 })),
  ]);
  expect(competing.filter(Boolean)).toHaveLength(1);
  const read = await Effect.runPromise(reopen().read());
  expect(read).toMatchObject({
    revision: 0,
    allowance: 3,
    paused: true,
    resuming: [{ issue: 1, index: 0, questionId: 'q', run: { id: 'run-1', ordinal: 1 } }],
    admissions: first.admissions,
    actions: first.actions,
    cycle: first.cycle,
    recovering: first.recovering,
    released: first.released,
  });
  expect(await Effect.runPromise(store.save({ ...read, revision: 0 }))).toBe(false);
  const published: ScheduleState = {
    ...read,
    revision: 1,
    paused: false,
    actions: read.actions?.map((record) =>
      record.action.id === rebaseAction.id
        ? {
            action: rebaseAction,
            state: 'published',
            publishedRevision: 1,
            repairConfirmedRevision: 1,
            observedFailures: [
              { head: 'd'.repeat(40), checks: ['Optional audit'], observedRevision: 1 },
            ],
            result: {
              kind: 'published-pr',
              pr: 102,
              head: 'd'.repeat(40),
              url: 'https://github.com/rafaeltab/wallpaperdb/pull/102',
              rebase: {
                branch: rebase.branch,
                previousHead: rebase.expectedHead,
                previousTarget: rebase.previousTarget,
                target: rebase.target,
                onto: rebase.onto,
                previousChecks: rebase.checks,
              },
            },
          }
        : record
    ),
  };
  expect(await Effect.runPromise(store.save(published))).toBe(true);
  expect(await Effect.runPromise(reopen().read())).toEqual(published);
  const entered = await Effect.runPromise(Deferred.make<void>());
  const release = await Effect.runPromise(Deferred.make<void>());
  const owning = Effect.runPromise(
    store.withCycle(
      Effect.gen(function* () {
        yield* Deferred.succeed(entered, undefined);
        yield* Deferred.await(release);
        return 'completed';
      })
    )
  );
  await Effect.runPromise(Deferred.await(entered));
  try {
    expect(
      Option.isNone(await Effect.runPromise(reopen().withCycle(Effect.succeed('competing'))))
    ).toBe(true);
  } finally {
    await Effect.runPromise(Deferred.succeed(release, undefined));
  }
  expect(Option.getOrUndefined(await owning)).toBe('completed');
  expect(
    Option.getOrUndefined(await Effect.runPromise(reopen().withCycle(Effect.succeed('next'))))
  ).toBe('next');
  await expect(
    Effect.runPromise(
      store.withCycle(
        Effect.fail(new Unavailable({ operation: 'controlled-cycle-failure', cause: null }))
      )
    )
  ).rejects.toMatchObject({ operation: 'controlled-cycle-failure' });
  expect(
    Option.getOrUndefined(
      await Effect.runPromise(reopen().withCycle(Effect.succeed('after-failure')))
    )
  ).toBe('after-failure');
  const retry: ScheduleState = {
    ...published,
    revision: 2,
    actions: published.actions?.map((record) =>
      record.state === 'queued'
        ? { action: record.action, state: 'failed', reason: 'Issue authorization was withdrawn' }
        : record
    ),
    resuming: [
      { issue: 1, index: 1, runId: 'failed-review', run: { id: 'failed-review', ordinal: 2 } },
    ],
  };
  expect(await Effect.runPromise(store.save(retry))).toBe(true);
  expect(await Effect.runPromise(reopen().read())).toEqual(retry);
}
