import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { Unavailable } from '../../src/capabilities/job/index.js';
import type {
  RebaseHosting,
  RebaseSource,
  ReplayComparison,
} from '../../src/capabilities/rebase/index.js';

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

export async function assertResolvedComparison({
  source,
  comparison,
  droppedHistory,
  otherHistory,
  resolved,
}: {
  source: RebaseSource;
  comparison: ReplayComparison;
  droppedHistory: string;
  otherHistory: string;
  resolved: string;
}) {
  for (const rejected of [comparison.expectedHead, droppedHistory, otherHistory])
    expect(await Effect.runPromise(source.retainResolution(comparison, rejected))).toBe(false);
  expect(await Effect.runPromise(source.retainResolution(comparison, resolved))).toBe(true);
}

interface HostingFixture {
  host: RebaseHosting;
  pr: number;
  head: string;
  previousHead: string;
  originalTarget: string;
  hideEarlierHistory: () => Promise<void>;
}

const run = Effect.runPromise;

async function expectUnavailable(
  observation: Effect.Effect<unknown, Unavailable>,
  operation: string
) {
  expect(await run(Effect.flip(observation))).toMatchObject({ operation });
}

export function rebaseHostingContract(
  withFixture: (exercise: (fixture: HostingFixture) => Promise<void>) => Promise<void>
) {
  it('observes the current PR and its target comparison', () =>
    withFixture(async ({ host, pr, head, originalTarget }) => {
      const topic = await run(host.observe(pr));
      expect(topic).toMatchObject({
        pr,
        head,
        target: originalTarget,
        open: true,
        sameRepository: true,
      });
      expect(await run(host.observeComparison(pr, originalTarget))).toEqual({
        topic: expect.objectContaining({ branch: topic.branch, head, target: originalTarget }),
        destinationHead: topic.targetHead,
      });
    }));

  it('reports absent PR observations through the typed failure channel', () =>
    withFixture(async ({ host, pr, originalTarget }) => {
      const missing = pr + 1000;
      await expectUnavailable(host.observe(missing), 'observe-rebase-pull');
      await expectUnavailable(
        host.observeComparison(missing, originalTarget),
        'observe-rebase-comparison'
      );
      await expectUnavailable(
        host.observeComparison(pr, originalTarget, missing),
        'observe-rebase-comparison'
      );
    }));

  it('ties earlier target rewrites to the current PR comparison', () =>
    withFixture(async ({ host, pr, previousHead, hideEarlierHistory }) => {
      const topic = await run(host.observe(pr));
      expect(await run(host.targetHistory(topic))).toEqual({
        kind: 'observed',
        previousHeads: [previousHead],
      });
      expect(await run(host.targetHistory({ ...topic, target: 'different' }))).toEqual({
        kind: 'changed',
      });
      await hideEarlierHistory();
      expect(await run(host.targetHistory(topic))).toEqual({ kind: 'incomplete' });
    }));

  it('reconciles an exact retarget after refusing missing and stale comparisons', () =>
    withFixture(async ({ host, pr, head, originalTarget }) => {
      const topic = await run(host.observe(pr));
      const destination = await run(host.observeComparison(pr, 'main'));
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
        host.retarget({ ...retarget, destinationPr: pr + 1000 }),
        'retarget-rebase-pull'
      );
      for (const stale of [
        { branch: 'different' },
        { head: 'e'.repeat(40) },
        { previousTarget: 'different' },
        { destinationHead: 'e'.repeat(40) },
      ]) {
        expect(await run(host.retarget({ ...retarget, ...stale }))).toBe(false);
        expect(await run(host.observe(pr))).toMatchObject({ head, target: originalTarget });
      }
      expect(await run(host.retarget(retarget))).toBe(true);
      expect(await run(host.observe(pr))).toMatchObject({ pr, head, target: 'main' });
    }));
}
