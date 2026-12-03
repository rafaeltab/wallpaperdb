import { rebaseHostingContract, rebaseLeaseContract } from './fixtures/rebase-contract.js';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type {
  PullComparison,
  RebaseHosting,
  RebaseSource,
} from '../src/capabilities/rebase/index.js';
import { managedRebase } from '../src/capabilities/rebase/index.js';
import { Unavailable } from '../src/capabilities/job/index.js';

const commit = (digit: string) => digit.repeat(40);
const old = commit('a');
const base = commit('b');
const replayed = commit('c');
const url = 'https://github.com/rafaeltab/wallpaperdb/pull/42';
const request = {
  topic: { pr: 42, head: old },
  destination: { kind: 'branch' as const, branch: 'main' },
};
function fixture(replayHead = replayed, sameTarget = false) {
  let topic: PullComparison = {
    pr: 42,
    url,
    branch: 'topic',
    head: old,
    target: sameTarget ? 'main' : 'old-base',
    targetHead: sameTarget ? base : commit('d'),
    open: true,
    sameRepository: true,
    checks: [{ name: 'Build, Lint, and Test', state: 'passed' }],
  };
  const remote = new Map([
    ['topic', old],
    ['main', base],
    ['old-base', topic.targetHead],
  ]);
  const parents = new Map([
    [old, topic.targetHead],
    [base, commit('d')],
    [replayed, base],
  ]);
  const ancestors = (head: string) => {
    const chain = [];
    for (let commit: string | undefined = head; commit; commit = parents.get(commit))
      chain.push(commit);
    return chain;
  };
  let retargetLost = false;
  let advanceOnPush: string | undefined;
  let externalHead: string | undefined;
  let pushes = 0;
  let edits = 0;
  const host: RebaseHosting = {
    observe: () => Effect.sync(() => topic),
    targetHistory: () => Effect.succeed({ kind: 'observed', previousHeads: [] }),
    retarget: (_pr, branch) =>
      Effect.gen(function* () {
        edits++;
        topic = { ...topic, target: branch, targetHead: base };
        if (retargetLost)
          yield* new Unavailable({ operation: 'lost-retarget-response', cause: null });
      }),
  };
  const source: RebaseSource = {
    remoteHead: (branch) => Effect.sync(() => remote.get(branch)),
    boundary: (head, otherHeads) =>
      Effect.sync(() => {
        const known = new Set(otherHeads.flatMap(ancestors));
        return ancestors(head).find((ancestor) => known.has(ancestor));
      }),
    replay: () => Effect.succeed({ kind: 'replayed', head: replayHead }),
    publish: (branch, expected, next) =>
      Effect.gen(function* () {
        pushes++;
        if (externalHead) {
          remote.set(branch, externalHead);
          topic = { ...topic, head: externalHead };
        }
        if (remote.get(branch) !== expected) return 'lease-rejected';
        remote.set(branch, next);
        topic = { ...topic, head: next, checks: [] };
        if (advanceOnPush) {
          remote.set('main', advanceOnPush);
          yield* new Unavailable({ operation: 'lost-push-response', cause: null });
        }
        return 'published';
      }),
  };
  return {
    host,
    source,
    service: () => managedRebase(host, source),
    updateTopic: (head: string) => {
      remote.set(topic.branch, head);
      topic = { ...topic, head, checks: [] };
    },
    loseRetargetResponse: () => {
      retargetLost = true;
    },
    concurrentPush: (head: string) => {
      externalHead = head;
    },
    losePushWhileDestinationMoves: (head: string, forward: boolean) => {
      parents.set(head, forward ? base : commit('d'));
      advanceOnPush = head;
    },
    moveDestination: (head: string) => remote.set('main', head),
    get: () => ({ topic, pushes, edits }),
  };
}
async function prepare(service: ReturnType<typeof managedRebase>) {
  const pinned = await Effect.runPromise(service.advance(request));
  if (pinned.kind !== 'checkpoint') throw new Error('Missing pin');
  const staged = await Effect.runPromise(service.advance(request, pinned.progress));
  if (staged.kind !== 'checkpoint') throw new Error('Missing replay');
  return staged.progress;
}

it('recovers publication after losing the retarget response and returns the observed PR head', async () => {
  const f = fixture();
  const staged = await prepare(f.service());
  f.loseRetargetResponse();
  await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
  expect(f.get()).toMatchObject({ topic: { head: replayed, target: 'main' } });
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'published',
    result: { pr: 42, url, head: replayed, previousHead: old, onto: base, target: 'main' },
  });
  expect(f.get()).toMatchObject({ pushes: 1, edits: 1 });
});

it('re-observes a rejected lease and preserves the other writer’s head and target', async () => {
  const f = fixture();
  const staged = await prepare(f.service());
  const concurrent = commit('e');
  f.concurrentPush(concurrent);
  expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
    kind: 'pending',
  });
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'failed',
  });
  expect(f.get()).toMatchObject({
    topic: { head: concurrent, target: 'old-base' },
    pushes: 1,
    edits: 0,
  });
});

it('preserves the target when the pinned destination moves before a metadata-only rebase', async () => {
  const f = fixture(old);
  const staged = await prepare(f.service());
  f.moveDestination(commit('e'));
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'failed',
  });
  expect(f.get()).toMatchObject({ topic: { head: old, target: 'old-base' }, pushes: 0, edits: 0 });
});

rebaseLeaseContract(async () => {
  const f = fixture();
  return {
    source: f.source,
    branch: 'topic',
    old,
    replayed,
    concurrentPush: async () => {
      const current = commit('e');
      f.updateTopic(current);
      return current;
    },
  };
});

it('observes the retargeted PR through the controlled hosting port', () =>
  rebaseHostingContract(fixture().host, 42, old));

it('reconciles an already-pushed head when the destination advances during an uncertain push', async () => {
  const f = fixture();
  const staged = await prepare(f.service());
  f.losePushWhileDestinationMoves(commit('e'), true);
  await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
  expect(f.get()).toMatchObject({ topic: { head: replayed, target: 'old-base' } });
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'published',
    result: { pr: 42, head: replayed, target: 'main', onto: base },
  });
  expect(f.get()).toMatchObject({ pushes: 1, edits: 1 });
});

it.each([false, true])(
  'retains the partial publication while the destination is divergent (same target: %s)',
  async (sameTarget) => {
    const f = fixture(replayed, sameTarget);
    const target = sameTarget ? 'main' : 'old-base';
    const staged = await prepare(f.service());
    f.losePushWhileDestinationMoves(commit('e'), false);
    await expect(Effect.runPromise(f.service().advance(request, staged))).rejects.toThrow();
    expect(await Effect.runPromise(f.service().advance(request, staged))).toEqual({
      kind: 'pending',
    });
    expect(f.get()).toMatchObject({ topic: { head: replayed, target }, pushes: 1, edits: 0 });
    f.moveDestination(base);
    expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
      kind: 'published',
      result: { pr: 42, head: replayed, target: 'main' },
    });
  }
);

it('revalidates the pinned destination before completing a same-target no-op', async () => {
  const f = fixture(old, true);
  const staged = await prepare(f.service());
  f.moveDestination(commit('e'));
  expect(await Effect.runPromise(f.service().advance(request, staged))).toMatchObject({
    kind: 'failed',
  });
  expect(f.get()).toMatchObject({ topic: { head: old, target: 'main' }, pushes: 0, edits: 0 });
});
