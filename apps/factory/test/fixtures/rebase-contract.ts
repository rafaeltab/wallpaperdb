import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { RebaseHosting, RebaseSource } from '../../src/capabilities/rebase/index.js';

export function rebaseLeaseContract(
  setup: () => Promise<{
    source: RebaseSource;
    branch: string;
    old: string;
    replayed: string;
    concurrentPush: () => Promise<string>;
  }>
) {
  it('publishes the pinned replay with a current lease', async () => {
    const { source, branch, old, replayed } = await setup();
    expect(await Effect.runPromise(source.publish(branch, old, replayed))).toBe('published');
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(replayed);
  });

  it('preserves a concurrent push when the expected head lease is rejected', async () => {
    const { source, branch, old, replayed, concurrentPush } = await setup();
    const competing = await concurrentPush();
    expect(await Effect.runPromise(source.publish(branch, old, replayed))).toBe('lease-rejected');
    expect(await Effect.runPromise(source.remoteHead(branch))).toBe(competing);
  });
}

export async function rebaseHostingContract(
  host: RebaseHosting,
  pr: number,
  head: string,
  previousHead: string,
  hideEarlierHistory: () => Promise<void>
) {
  const topic = await Effect.runPromise(host.observe(pr));
  expect(topic).toMatchObject({
    pr,
    head,
    target: 'old-base',
    open: true,
    sameRepository: true,
  });
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({
    kind: 'observed',
    previousHeads: [previousHead],
  });
  await hideEarlierHistory();
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({ kind: 'incomplete' });
  await Effect.runPromise(host.retarget(pr, 'main'));
  expect(await Effect.runPromise(host.observe(pr))).toMatchObject({ pr, head, target: 'main' });
  expect(await Effect.runPromise(host.targetHistory(topic))).toEqual({ kind: 'changed' });
}
