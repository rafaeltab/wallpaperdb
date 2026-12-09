import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { Unavailable } from '../src/capabilities/job/index.js';
import {
  ciFailureEvidence,
  ciRepairChecks,
  type ActionRecord,
  currentCiRepairComparisons,
  type ObservedCiFailure,
  retainCiFailure,
} from '../src/capabilities/plan/index.js';
import type {
  PublishedRebase,
  PullComparison,
  RebaseSource,
} from '../src/capabilities/rebase/index.js';
import { controlledScheduleStore } from './fixtures/schedule-store.js';
import { capabilityTests } from './helpers/tags.js';

const comparison: PublishedRebase = {
  pr: 42,
  url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
  branch: 'topic',
  head: 'b'.repeat(40),
  target: 'base-a',
  previousHead: 'a'.repeat(40),
  previousTarget: 'main',
  onto: 'c'.repeat(40),
  previousChecks: [],
};
const advancedHead = 'd'.repeat(40);
const passingChecks = ['Build, Lint, and Test', 'E2E Tests', 'Container E2E Tests'];
const audit = 'Optional audit';

function observeRepairChecks({
  live,
  checkPassingHead = true,
  source = {},
  ignored = Effect.die('Unexpected saved CI exclusions read'),
}: {
  live?: Partial<PullComparison>;
  checkPassingHead?: boolean;
  source?: Partial<Pick<RebaseSource, 'boundary' | 'remoteHead'>>;
  ignored?: Effect.Effect<readonly string[], Unavailable>;
}) {
  return Effect.runPromise(
    ciRepairChecks(
      {
        observe: (pr) =>
          Effect.sync(() => {
            expect(pr).toBe(comparison.pr);
            return {
              ...comparison,
              targetHead: comparison.onto,
              open: true,
              sameRepository: true,
              checks: [
                ...passingChecks.map((name) => ({ name, state: 'passed' as const })),
                ...(live?.failingNames ?? []).map((name) => ({ name, state: 'failed' as const })),
              ],
              ...live,
            };
          }),
      },
      {
        remoteHead: () => Effect.die('Unexpected remote head read'),
        boundary: () => Effect.die('Unexpected ancestry proof'),
        ...source,
      },
      ignored
    ).observe(comparison, checkPassingHead)
  );
}

it.each([
  { sameRepository: false },
  { pr: 43 },
  { url: 'https://github.com/other/wallpaperdb/pull/42' },
])(
  'rejects an unowned observation even when the host reports it closed (%j)',
  capabilityTests,
  async (live) => {
    expect(
      await observeRepairChecks({ live: { open: false, failingNames: [audit], ...live } })
    ).toStrictEqual({ kind: 'superseded' });
  }
);

it('recognizes closure only for the published pull request', capabilityTests, async () => {
  expect(await observeRepairChecks({ live: { open: false, failingNames: [audit] } })).toStrictEqual(
    { kind: 'closed' }
  );
});

it(
  'reports an unchanged open comparison without reading Git or saved exclusions when no failure was observed',
  capabilityTests,
  async () => {
    expect(await observeRepairChecks({ checkPassingHead: false })).toStrictEqual({
      kind: 'pending',
      comparisonOpen: true,
    });
  }
);

it.each([
  { branch: 'moved-topic', target: 'base-b', remoteHead: comparison.head },
  { branch: 'moved-topic', target: comparison.target, remoteHead: advancedHead },
  { branch: comparison.branch, target: 'base-b', remoteHead: advancedHead },
])(
  'requires the remote ref to corroborate a moved comparison ($branch, $target, $remoteHead)',
  capabilityTests,
  async ({ branch, target, remoteHead }) => {
    const live = { branch, head: advancedHead, target };
    const result = await observeRepairChecks({
      live: { ...live, failingNames: [audit] },
      source: {
        remoteHead: (branch) =>
          Effect.sync(() => {
            expect(branch).toBe(live.branch);
            return remoteHead;
          }),
      },
    });
    expect(result).toStrictEqual(
      remoteHead === advancedHead
        ? { kind: 'superseded', live, rawFailure: { head: advancedHead, checks: [audit] } }
        : { kind: 'pending' }
    );
  }
);

it(
  'retains the raw failure of an advanced head without proving ancestry when pinned to the published head',
  capabilityTests,
  async () => {
    expect(
      await observeRepairChecks({
        checkPassingHead: false,
        live: { head: advancedHead, failingNames: [audit] },
        source: { remoteHead: () => Effect.succeed(advancedHead) },
      })
    ).toStrictEqual({
      kind: 'superseded',
      live: { branch: comparison.branch, head: advancedHead, target: comparison.target },
      rawFailure: { head: advancedHead, checks: [audit] },
    });
  }
);

it(
  'does not classify checks on an advanced head whose ancestry could not be proved',
  capabilityTests,
  async () => {
    expect(
      await observeRepairChecks({
        live: { head: advancedHead, failingNames: [audit] },
        source: {
          remoteHead: () => Effect.succeed(advancedHead),
          boundary: () => Effect.succeed(comparison.onto),
        },
      })
    ).toStrictEqual({
      kind: 'superseded',
      live: { branch: comparison.branch, head: advancedHead, target: comparison.target },
      rawFailure: { head: advancedHead, checks: [audit] },
    });
  }
);

it(
  'classifies a proved advanced head under the saved exclusions and retains its raw failures',
  capabilityTests,
  async () => {
    expect(
      await observeRepairChecks({
        live: { head: advancedHead, failingNames: [audit] },
        source: {
          remoteHead: () => Effect.succeed(advancedHead),
          boundary: (head, oldBaseHeads) =>
            Effect.sync(() => {
              expect(head).toBe(advancedHead);
              expect(oldBaseHeads).toEqual([comparison.head]);
              return comparison.head;
            }),
        },
        ignored: Effect.succeed([audit]),
      })
    ).toStrictEqual({
      kind: 'passing',
      head: advancedHead,
      checks: passingChecks,
      ignored: [audit],
      rawFailure: { head: advancedHead, checks: [audit] },
    });
  }
);

it(
  'keeps pending CI on a proved advanced head distinct from the open pinned comparison',
  capabilityTests,
  async () => {
    expect(
      await observeRepairChecks({
        live: {
          head: advancedHead,
          checks: [{ name: 'Build, Lint, and Test', state: 'pending' }],
        },
        source: {
          remoteHead: () => Effect.succeed(advancedHead),
          boundary: () => Effect.succeed(comparison.head),
        },
        ignored: Effect.succeed([]),
      })
    ).toStrictEqual({ kind: 'pending', rawFailure: undefined, comparisonOpen: undefined });
  }
);

function publication(
  id: string,
  revision: number,
  { pr, url, branch, head, target }: ObservedCiFailure
): Extract<ActionRecord, { state: 'published' }> {
  const previousHead = 'a'.repeat(40);
  return {
    state: 'published',
    publishedRevision: revision,
    action: {
      id,
      kind: 'rebase',
      reason: 'Move topic',
      dependsOn: [],
      topic: { kind: 'pr', pr, head: previousHead },
      destination: { kind: 'branch', branch: target },
    },
    result: {
      kind: 'published-pr',
      pr,
      url,
      head,
      rebase: {
        branch,
        target,
        previousTarget: 'main',
        previousHead,
        onto: previousHead,
        previousChecks: [],
      },
    },
  };
}

it.each([
  { advancedRevision: undefined, advances: false },
  { advancedRevision: 9, advances: false },
  { advancedRevision: 10, advances: false },
  { advancedRevision: 11, advances: true },
])(
  'advances the observed comparison only with newer terminal evidence (revision $advancedRevision)',
  capabilityTests,
  ({ advancedRevision, advances }) => {
    const observedHead = 'c'.repeat(40);
    const advancedHead = 'd'.repeat(40);
    const comparison = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      target: 'base-a',
      head: 'b'.repeat(40),
    };
    const checks = ['E2E Tests'];
    const source = {
      ...publication('moved', 8, { ...comparison, checks }),
      repairObservedHead: observedHead,
      repairObservedRevision: 10,
    };
    const failed: ActionRecord = {
      action: {
        kind: 'ci-repair',
        id: `repair:42:${observedHead}:8:1`,
        reason: 'Repair failed checks',
        pr: comparison.pr,
        head: observedHead,
        dependsOn: ['moved'],
      },
      state: 'failed',
      reason: 'Worker stopped',
      failedHead: advancedHead,
      advancedFailures: [
        { head: advancedHead, checks, observedRevision: advancedRevision, verified: true },
      ],
    };

    expect(currentCiRepairComparisons([failed, source])).toEqual([
      { ...comparison, head: advances ? advancedHead : observedHead, revision: advances ? 11 : 10 },
    ]);
  }
);

it(
  'uses the revision saved during failed verification even when the evidence is already retained',
  capabilityTests,
  async () => {
    const store = controlledScheduleStore();
    const initial = await Effect.runPromise(store.read());
    const failure = {
      pr: 42,
      url: 'https://github.com/rafaeltab/wallpaperdb/pull/42',
      branch: 'topic',
      head: 'b'.repeat(40),
      target: 'base-a',
      checks: ['Optional audit'],
    };
    const olderRevision = initial.revision + 1;
    const older = {
      ...publication('older', olderRevision, failure),
      observedFailures: [
        { head: failure.head, checks: failure.checks, observedRevision: olderRevision },
      ],
    };
    expect(
      await Effect.runPromise(
        store.save({
          ...initial,
          revision: olderRevision,
          actions: [older],
        })
      )
    ).toBe(true);

    const selectedRevision = olderRevision + 1;
    const selected = publication('selected', selectedRevision, {
      ...failure,
      head: 'c'.repeat(40),
      target: 'base-b',
    });
    const state = { ...initial, revision: selectedRevision, actions: [older, selected] };
    expect(await Effect.runPromise(store.save(state))).toBe(true);

    const updated = {
      ...state,
      revision: state.revision + 1,
      ignoredCiChecks: failure.checks,
    };
    const verifyCurrent = Effect.gen(function* () {
      expect(yield* store.save(updated)).toBe(true);
      return yield* Effect.fail(new Unavailable({ operation: 'verify-comparison', cause: null }));
    });
    const retained = await Effect.runPromise(retainCiFailure(store, failure, { verifyCurrent }));

    expect(retained).toEqual({ state: updated, record: undefined, launchChecks: [] });
    expect(await Effect.runPromise(store.read())).toEqual(updated);
  }
);

it(
  'retains fresh failure evidence without reviving checks covered by a later pass',
  capabilityTests,
  async () => {
    const store = controlledScheduleStore();
    const initial = await Effect.runPromise(store.read());
    const [covered, stillFailing, fresh] = passingChecks;
    const failure = { ...comparison, checks: [fresh] };
    const olderRevision = initial.revision + 1;
    const older = {
      ...publication('older', olderRevision, failure),
      observedFailures: [
        { head: failure.head, checks: [covered, stillFailing], observedRevision: olderRevision },
        { head: advancedHead, checks: [audit], observedRevision: olderRevision },
      ],
    };
    const retargeted = publication('retargeted', olderRevision + 1, {
      ...failure,
      target: 'base-b',
    });
    const passingRevision = olderRevision + 2;
    const passed: ActionRecord = {
      ...retargeted,
      action: {
        kind: 'ci-repair',
        id: 'passed',
        pr: failure.pr,
        head: failure.head,
        dependsOn: [retargeted.action.id],
        reason: 'CI passed',
      },
      publishedRevision: passingRevision,
      result: { ...retargeted.result, passingChecks: [covered] },
    };
    const savedActions = [older, retargeted, passed];
    for (const [index, record] of savedActions.entries()) {
      expect(
        await Effect.runPromise(
          store.save({
            ...initial,
            revision: record.publishedRevision ?? 0,
            actions: savedActions.slice(0, index + 1),
          })
        )
      ).toBe(true);
    }

    const retained = await Effect.runPromise(
      retainCiFailure(store, failure, { verifyCurrent: Effect.succeed(false) })
    );
    const actions = retained.state.actions ?? [];
    expect(retained.record).toBeUndefined();
    expect(retained.launchChecks).toEqual([]);
    expect(currentCiRepairComparisons(actions)).toEqual(currentCiRepairComparisons(savedActions));
    expect(actions[1]).toBe(retargeted);
    expect(actions[2]).toEqual(passed);
    expect(ciFailureEvidence(actions)).toEqual([
      { pr: failure.pr, head: advancedHead, checks: [audit], recordedRevision: olderRevision },
      {
        pr: failure.pr,
        head: failure.head,
        checks: [stillFailing, fresh],
        recordedRevision: passingRevision + 1,
      },
    ]);
  }
);

it(
  'invalidates an advanced head pass probe when a superseded repair reports a verified failure',
  capabilityTests,
  async () => {
    const store = controlledScheduleStore();
    const initial = await Effect.runPromise(store.read());
    const checks = [audit];
    const failure = { ...comparison, head: advancedHead, checks };
    const originalRevision = initial.revision + 1;
    const original = publication('original', originalRevision, { ...comparison, checks });
    const repair: ActionRecord = {
      state: 'failed',
      reason: 'Worker stopped',
      action: {
        kind: 'ci-repair',
        id: 'old-repair',
        pr: comparison.pr,
        head: comparison.head,
        dependsOn: [original.action.id],
        reason: 'Repair failed checks',
      },
    };
    const selectedRevision = originalRevision + 1;
    const selected = {
      ...publication('retargeted', selectedRevision, { ...failure, target: 'base-b' }),
      observedFailures: [{ head: advancedHead, checks, observedRevision: selectedRevision }],
      ciPassProbe: selectedRevision,
    };
    expect(
      await Effect.runPromise(
        store.save({ ...initial, revision: originalRevision, actions: [original, repair] })
      )
    ).toBe(true);
    expect(
      await Effect.runPromise(
        store.save({
          ...initial,
          revision: selectedRevision,
          actions: [original, repair, selected],
        })
      )
    ).toBe(true);

    const retained = await Effect.runPromise(
      retainCiFailure(store, failure, {
        scope: {
          source: {
            id: original.action.id,
            comparison,
            publishedHead: comparison.head,
            revision: originalRevision,
          },
          verifiedAction: repair.action.id,
        },
      })
    );

    const revision = selectedRevision + 1;
    expect(retained.record).toBeUndefined();
    expect(retained.launchChecks).toEqual([]);
    expect(retained.state.revision).toBe(revision);
    expect(retained.state.actions).toEqual([
      original,
      {
        ...repair,
        advancedFailures: [
          { head: advancedHead, checks, observedRevision: revision, verified: true },
        ],
      },
      { ...selected, ciPassProbe: undefined },
    ]);
    expect(currentCiRepairComparisons(retained.state.actions ?? [])).toEqual([
      {
        pr: comparison.pr,
        url: comparison.url,
        branch: comparison.branch,
        head: advancedHead,
        target: 'base-b',
        revision: selectedRevision,
      },
    ]);
  }
);

it(
  'merges a superseded worker failure into a saved repair without reviving a passed check',
  capabilityTests,
  async () => {
    const store = controlledScheduleStore();
    const initial = await Effect.runPromise(store.read());
    const [passedCheck, retainedCheck, workerCheck] = passingChecks;
    const originalRevision = initial.revision + 1;
    const original = publication('original', originalRevision, { ...comparison, checks: [] });
    const worker: ActionRecord = {
      state: 'failed',
      reason: 'Worker stopped',
      action: {
        kind: 'ci-repair',
        id: `repair:${comparison.pr}:${comparison.head}:${originalRevision}:1`,
        pr: comparison.pr,
        head: comparison.head,
        dependsOn: [original.action.id],
        reason: 'Repair failed checks',
      },
      failedHead: advancedHead,
      advancedFailures: [
        { head: advancedHead, checks: [passedCheck, retainedCheck], verified: true },
      ],
    };
    const retargetedRevision = originalRevision + 1;
    const current = {
      pr: comparison.pr,
      url: comparison.url,
      branch: comparison.branch,
      head: advancedHead,
      target: 'base-b',
    };
    const retargeted = publication('retargeted', retargetedRevision, { ...current, checks: [] });
    const selectedRevision = retargetedRevision + 1;
    const selected: ActionRecord = {
      ...retargeted,
      action: {
        kind: 'ci-repair',
        id: `repair:${current.pr}:${current.head}:${retargetedRevision}:1`,
        pr: current.pr,
        head: current.head,
        dependsOn: [retargeted.action.id],
        reason: 'CI passed',
      },
      publishedRevision: selectedRevision,
      result: { ...retargeted.result, passingChecks: [passedCheck] },
    };
    const queuedRevision = selectedRevision + 1;
    const queued: ActionRecord = {
      state: 'queued',
      action: {
        kind: 'ci-repair',
        id: `repair:${current.pr}:${current.head}:${selectedRevision}:1`,
        pr: current.pr,
        head: current.head,
        dependsOn: [selected.action.id],
        reason: 'Repair failed checks',
      },
    };
    const savedStates = [
      { revision: originalRevision, actions: [original, worker] },
      { revision: retargetedRevision, actions: [original, worker, retargeted] },
      {
        revision: selectedRevision,
        actions: [original, worker, retargeted, selected],
        ignoredCiChecks: [retainedCheck],
      },
      { revision: queuedRevision, actions: [original, worker, retargeted, selected, queued] },
    ];
    for (const state of savedStates) {
      expect(await Effect.runPromise(store.save({ ...initial, ...state }))).toBe(true);
    }

    const workerReport = await Effect.runPromise(
      retainCiFailure(
        store,
        { ...comparison, head: advancedHead, checks: [workerCheck] },
        {
          scope: {
            source: {
              id: original.action.id,
              comparison,
              publishedHead: comparison.head,
              revision: originalRevision,
            },
            verifiedAction: worker.action.id,
          },
        }
      )
    );

    expect(workerReport.record).toBeUndefined();
    expect(workerReport.launchChecks).toEqual([]);
    const retainedWorker = workerReport.state.actions?.find(
      ({ action }) => action.id === worker.action.id
    );
    expect(retainedWorker?.advancedFailures).toEqual([
      {
        head: advancedHead,
        checks: [retainedCheck, workerCheck],
        observedRevision: queuedRevision + 1,
        verified: true,
      },
    ]);
    expect(currentCiRepairComparisons(workerReport.state.actions ?? [])).toEqual([
      { ...current, revision: selectedRevision },
    ]);

    const currentReport = await Effect.runPromise(
      retainCiFailure(store, { ...current, checks: [audit] })
    );

    expect(currentReport.record).toMatchObject({
      ...queued,
      failureObservedRevision: queuedRevision + 2,
    });
    expect(currentReport.record?.failingChecks?.slice().sort()).toEqual(
      [retainedCheck, workerCheck, audit].sort()
    );
    expect(currentReport.launchChecks).toEqual([audit]);
    expect((await Effect.runPromise(store.read())).actions?.at(-1)).toEqual(currentReport.record);
  }
);
