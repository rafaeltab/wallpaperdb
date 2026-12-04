import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { Unavailable } from '../src/capabilities/job/index.js';
import {
  type ActionRecord,
  type ObservedCiFailure,
  retainCiFailure,
} from '../src/capabilities/plan/index.js';
import { controlledScheduleStore } from './fixtures/schedule-store.js';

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

it('uses the revision saved during failed verification even when the evidence is already retained', async () => {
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
});
