import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { PullComparison } from '@wallpaperdb/factory-capabilities/rebase';
import { drivenAdapterUnitTests } from '@wallpaperdb/factory-test-fixtures/tags';
import { githubRebaseHosting, type githubRequests } from '../src/index.js';

const sha = (char: string) => char.repeat(40);
const topic: PullComparison = {
  pr: 700,
  url: 'https://github.com/rafaeltab/wallpaperdb/pull/700',
  branch: 'feat/child',
  head: sha('a'),
  target: 'feat/parent',
  targetHead: sha('b'),
  open: true,
  sameRepository: true,
  checks: [],
};

function stubRequests(read: () => Promise<unknown>): ReturnType<typeof githubRequests> {
  return Object.assign(async () => read(), {
    guardedMutation: async () => true,
    waitForBudget: async () => undefined,
    snapshot: () => ({
      primary: { remaining: null, resetAt: null, limit: null },
      secondary: { retryAfter: null },
      deferredAutomaticStarts: 0,
    }),
  }) as unknown as ReturnType<typeof githubRequests>;
}

function historyResponse(
  nodes: unknown[],
  overrides: { hasPreviousPage?: boolean; headRefOid?: string; baseRefName?: string } = {}
) {
  return {
    data: {
      repository: {
        pullRequest: {
          number: topic.pr,
          state: 'OPEN',
          headRefOid: overrides.headRefOid ?? topic.head,
          baseRefName: overrides.baseRefName ?? topic.target,
          baseRefOid: topic.targetHead,
          timelineItems: {
            pageInfo: { hasPreviousPage: overrides.hasPreviousPage ?? false },
            nodes,
          },
        },
      },
    },
  };
}

it(
  'collects force-pushed target heads up to the latest base change boundary',
  drivenAdapterUnitTests,
  async () => {
    const hosting = githubRebaseHosting(
      stubRequests(async () =>
        historyResponse([
          {
            __typename: 'BaseRefForcePushedEvent',
            ref: { prefix: 'refs/heads/', name: topic.target },
            beforeCommit: { oid: sha('0') },
          },
          { __typename: 'BaseRefChangedEvent' },
          {
            __typename: 'BaseRefDeletedEvent',
            baseRefName: 'feat/other',
          },
          {
            __typename: 'BaseRefForcePushedEvent',
            ref: { prefix: 'refs/heads/', name: 'feat/other' },
            beforeCommit: { oid: sha('9') },
          },
          {
            __typename: 'BaseRefForcePushedEvent',
            ref: { prefix: 'refs/heads/', name: topic.target },
            beforeCommit: { oid: sha('1') },
          },
          {
            __typename: 'BaseRefForcePushedEvent',
            ref: { prefix: 'refs/heads/', name: topic.target },
            beforeCommit: { oid: sha('2') },
          },
        ])
      )
    );
    const result = await Effect.runPromise(hosting.targetHistory(topic));
    expect(result).toEqual({ kind: 'observed', previousHeads: [sha('2'), sha('1')] });
  }
);

it(
  'reports incomplete target history when a page is truncated or target ref deletion occurs',
  drivenAdapterUnitTests,
  async () => {
    const truncated = githubRebaseHosting(
      stubRequests(async () => historyResponse([], { hasPreviousPage: true }))
    );
    expect(await Effect.runPromise(truncated.targetHistory(topic))).toEqual({ kind: 'incomplete' });

    const deleted = githubRebaseHosting(
      stubRequests(async () =>
        historyResponse([{ __typename: 'BaseRefDeletedEvent', baseRefName: topic.target }])
      )
    );
    expect(await Effect.runPromise(deleted.targetHistory(topic))).toEqual({ kind: 'incomplete' });

    const unknownEvent = githubRebaseHosting(stubRequests(async () => historyResponse([null])));
    expect(await Effect.runPromise(unknownEvent.targetHistory(topic))).toEqual({
      kind: 'incomplete',
    });
  }
);

it(
  'reports changed when the PR comparison no longer matches the expected topic',
  drivenAdapterUnitTests,
  async () => {
    const hosting = githubRebaseHosting(
      stubRequests(async () => historyResponse([], { headRefOid: sha('c') }))
    );
    expect(await Effect.runPromise(hosting.targetHistory(topic))).toEqual({ kind: 'changed' });
  }
);
