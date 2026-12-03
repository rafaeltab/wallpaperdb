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
function fixture(replayHead = replayed) {
  let topic: PullComparison = {
    pr: 42,
    url,
    branch: 'topic',
    head: old,
    target: 'old-base',
    targetHead: commit('d'),
    open: true,
    sameRepository: true,
    checks: [{ name: 'Build, Lint, and Test', state: 'passed' }],
  };
  const remote = new Map([
    ['topic', old],
    ['main', base],
    ['old-base', topic.targetHead],
  ]);
  let retargetLost = false;
  let externalHead: string | undefined;
  let pushes = 0;
  let edits = 0;
  const host: RebaseHosting = {
    observe: () => Effect.sync(() => topic),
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
    boundary: (_head, heads) => Effect.succeed(heads[0]),
    replay: () => Effect.succeed({ kind: 'replayed', head: replayHead }),
    publish: (branch, expected, next) =>
      Effect.sync(() => {
        pushes++;
        if (externalHead) {
          remote.set(branch, externalHead);
          topic = { ...topic, head: externalHead };
        }
        if (remote.get(branch) !== expected) return 'lease-rejected';
        remote.set(branch, next);
        topic = { ...topic, head: next, checks: [] };
        return 'published';
      }),
  };
  return {
    service: () => managedRebase(host, source),
    loseRetargetResponse: () => {
      retargetLost = true;
    },
    concurrentPush: (head: string) => {
      externalHead = head;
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
