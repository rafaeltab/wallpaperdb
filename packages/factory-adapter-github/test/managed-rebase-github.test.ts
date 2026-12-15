import type { PullComparison } from '@wallpaperdb/factory-capabilities/rebase';
import { drivenAdapterIntegrationTests, sendTo } from '@wallpaperdb/factory-test-fixtures';
import type { SelectedPullRequest } from '@wallpaperdb/github-sdk';
import { type GitHubTester, httpDriver } from '@wallpaperdb/github-tester';
import { Effect } from 'effect';
import { expect, it } from 'vitest';
import { githubRebaseHosting } from '../src/index.js';
import { intercepted, withSimulatedGitHub } from './fixtures/github-reads.js';

type Events = SelectedPullRequest['latestBaseRefEvents']['events'];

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

/** Pull request #700 as `topic` describes it, in a history of which GitHub shows these events. */
async function withTopic(
  work: (fixture: {
    github: GitHubTester;
    history: (events?: Events) => ReturnType<typeof observed>;
  }) => Promise<void>
) {
  await withSimulatedGitHub(
    '2026-12-01T00:00:00Z',
    async (github) => {
      github.forceMoveBranch(topic.target, topic.targetHead);
      github.createPullRequest({
        number: topic.pr,
        headRefName: topic.branch,
        headRefOid: topic.head,
        baseRefName: topic.target,
      });
      await work({ github, history: (events) => observed(github, events) });
    },
    httpDriver()
  );
}

function observed(github: GitHubTester, events?: Events) {
  const send = sendTo(
    intercepted(github.github, {
      pullRequest: () =>
        events && { fields: { latestBaseRefEvents: { events, hasEarlier: false } } },
    })
  );
  const guardedMutation = () => Promise.reject(new Error('Unexpected write'));
  return Effect.runPromise(githubRebaseHosting({ send, guardedMutation }).targetHistory(topic));
}

function pushTarget(github: GitHubTester, ...heads: readonly string[]) {
  for (const head of [...heads, topic.targetHead]) github.forceMoveBranch(topic.target, head);
}

it(
  'collects the heads the target was force-pushed from since the pull request targets it',
  drivenAdapterIntegrationTests,
  async () => {
    await withTopic(async ({ github, history }) => {
      expect(await history()).toEqual({ kind: 'observed', previousHeads: [] });
      pushTarget(github, sha('1'), sha('2'));
      expect(await history()).toEqual({
        kind: 'observed',
        previousHeads: [sha('2'), sha('1'), topic.targetHead],
      });

      github.updatePullRequest(topic.pr, { baseRefName: 'main' });
      github.updatePullRequest(topic.pr, { baseRefName: topic.target });
      pushTarget(github, sha('3'));
      expect(await history()).toEqual({
        kind: 'observed',
        previousHeads: [sha('3'), topic.targetHead],
      });
    });
  }
);

it('passes over what happened to another branch', drivenAdapterIntegrationTests, async () => {
  await withTopic(async ({ history }) => {
    const forcePushed = (name: string, before: string): Events[number] => ({
      __typename: 'BaseRefForcePushedEvent',
      ref: { prefix: 'refs/heads/', name },
      beforeCommit: { oid: before },
    });
    const events: Events = [
      { __typename: 'BaseRefDeletedEvent', baseRefName: 'feat/other' },
      forcePushed('feat/other', sha('9')),
      forcePushed(topic.target, sha('1')),
    ];
    expect(await history(events)).toEqual({ kind: 'observed', previousHeads: [sha('1')] });
  });
});

it.each<{ name: string; events: Events }>([
  {
    name: 'the deletion of the target',
    events: [{ __typename: 'BaseRefDeletedEvent', baseRefName: topic.target }],
  },
  {
    name: 'the deletion of a branch GitHub does not name',
    events: [{ __typename: 'BaseRefDeletedEvent', baseRefName: null }],
  },
  { name: 'an event the token cannot see', events: [null] },
  {
    name: 'a force push of a branch that is gone',
    events: [{ __typename: 'BaseRefForcePushedEvent', ref: null, beforeCommit: { oid: sha('1') } }],
  },
  {
    name: 'a force push from a commit that is gone',
    events: [
      {
        __typename: 'BaseRefForcePushedEvent',
        ref: { prefix: 'refs/heads/', name: topic.target },
        beforeCommit: null,
      },
    ],
  },
])(
  'reports an incomplete history after $name',
  drivenAdapterIntegrationTests,
  async ({ events }) => {
    await withTopic(async ({ history }) => {
      expect(await history(events)).toEqual({ kind: 'incomplete' });
    });
  }
);

it(
  'reads the latest hundred events of a longer history',
  drivenAdapterIntegrationTests,
  async () => {
    await withTopic(async ({ github, history }) => {
      const heads = Array.from({ length: 100 }, (_, index) => index.toString(16).padStart(40, '1'));
      pushTarget(github, ...heads);
      expect(await history()).toEqual({ kind: 'incomplete' });

      github.updatePullRequest(topic.pr, { baseRefName: 'main' });
      github.updatePullRequest(topic.pr, { baseRefName: topic.target });
      pushTarget(github, sha('3'));
      expect(await history()).toEqual({
        kind: 'observed',
        previousHeads: [sha('3'), topic.targetHead],
      });
    });
  }
);

it.each<{ name: string; change: (github: GitHubTester) => void }>([
  {
    name: 'head',
    change: (github) => github.updatePullRequest(topic.pr, { headRefOid: sha('c') }),
  },
  {
    name: 'target',
    change: (github) => github.updatePullRequest(topic.pr, { baseRefName: 'main' }),
  },
  { name: 'target head', change: (github) => github.forceMoveBranch(topic.target, sha('d')) },
  { name: 'state', change: (github) => github.closePullRequest(topic.pr) },
])(
  'reports a changed comparison once the pull request has another $name',
  drivenAdapterIntegrationTests,
  async ({ change }) => {
    await withTopic(async ({ github, history }) => {
      change(github);
      expect(await history()).toEqual({ kind: 'changed' });
    });
  }
);
