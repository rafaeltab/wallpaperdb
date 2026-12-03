import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { Unavailable } from '../../src/capabilities/job/index.js';
import type { RebaseHosting, RebaseSource } from '../../src/capabilities/rebase/index.js';

export function rebaseSourceContract(
  setup: () => Promise<{
    source: RebaseSource;
    branch: string;
    expectedHead: string;
    oldBase: string;
    onto: string;
    concurrentPush: () => Promise<string>;
    conflictingDestination: () => Promise<string>;
  }>
) {
  const replay = async () => {
    const fixture = await setup();
    const { source, branch, expectedHead, oldBase, onto } = fixture;
    const boundary = await Effect.runPromise(source.boundary(expectedHead, [onto, oldBase]));
    expect(boundary).toBe(oldBase);
    if (!boundary) throw new Error('Missing replay boundary');
    const result = await Effect.runPromise(source.replay({ boundary, expectedHead, onto }));
    if (result.kind !== 'replayed') throw new Error('Replay failed');
    expect(await Effect.runPromise(source.boundary(result.head, [onto]))).toBe(onto);
    expect(await Effect.runPromise(source.boundary(result.head, [oldBase]))).not.toBe(oldBase);
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(expectedHead);
    return { ...fixture, head: result.head };
  };

  it('publishes the pinned replay with a current lease', async () => {
    const { source, branch, expectedHead, head } = await replay();
    expect(await Effect.runPromise(source.publish(branch, expectedHead, head))).toBe('published');
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(head);
  });

  it('preserves a concurrent push when the expected head lease is rejected', async () => {
    const { source, branch, expectedHead, head, concurrentPush } = await replay();
    const competing = await concurrentPush();
    expect(await Effect.runPromise(source.publish(branch, expectedHead, head))).toBe(
      'lease-rejected'
    );
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(competing);
  });

  it('reports a conflicted replay without moving the remote topic', async () => {
    const { source, branch, expectedHead, oldBase, conflictingDestination } = await setup();
    const onto = await conflictingDestination();
    expect(
      await Effect.runPromise(source.replay({ boundary: oldBase, expectedHead, onto }))
    ).toEqual({ kind: 'conflict' });
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(expectedHead);
  });
}

export async function rebaseHostingContract(
  host: RebaseHosting,
  pr: number,
  head: string,
  previousHead: string,
  hideEarlierHistory: () => Promise<void>,
  originalTarget = 'old-base'
) {
  const topic = await Effect.runPromise(host.observe(pr));
  expect(topic).toMatchObject({
    pr,
    head,
    target: originalTarget,
    open: true,
    sameRepository: true,
  });
  expect(await Effect.runPromise(host.observeComparison(pr, originalTarget))).toEqual({
    topic: expect.objectContaining({ branch: topic.branch, head, target: originalTarget }),
    destinationHead: topic.targetHead,
  });
  const missing = pr + 1000;
  const expectUnavailable = async (
    observation: Effect.Effect<unknown, Unavailable>,
    operation: string
  ) => {
    expect(await Effect.runPromise(Effect.flip(observation))).toMatchObject({ operation });
  };
  await expectUnavailable(
    host.observeComparison(missing, originalTarget),
    'observe-rebase-comparison'
  );
  await expectUnavailable(
    host.observeComparison(pr, originalTarget, missing),
    'observe-rebase-comparison'
  );
  await expectUnavailable(host.observe(missing), 'observe-rebase-pull');
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({
    kind: 'observed',
    previousHeads: [previousHead],
  });
  await hideEarlierHistory();
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({ kind: 'incomplete' });
  const destination = await Effect.runPromise(host.observeComparison(pr, 'main'));
  if (!destination?.destinationHead) throw new Error('Missing destination head');
  const retarget = {
    pr,
    branch: topic.branch,
    head: topic.head,
    previousTarget: topic.target,
    target: 'main',
    destinationHead: destination.destinationHead,
  };
  await expectUnavailable(
    host.retarget({ ...retarget, destinationPr: missing }),
    'retarget-rebase-pull'
  );
  expect(await Effect.runPromise(host.retarget({ ...retarget, previousTarget: 'different' }))).toBe(
    false
  );
  expect(await Effect.runPromise(host.observe(pr))).toMatchObject({ head, target: originalTarget });
  expect(await Effect.runPromise(host.retarget(retarget))).toBe(true);
  expect(await Effect.runPromise(host.observe(pr))).toMatchObject({ pr, head, target: 'main' });
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({ kind: 'changed' });
}
