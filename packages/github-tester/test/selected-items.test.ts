import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const manyLabels = Array.from({ length: 101 }, (_, index) => `label-${index}`);

it(
  'reads the chosen fields of issues and pull requests in one request and each failure by itself',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ title: 'Choose fields', labels: ['bug'] });
      const crowded = tester.createIssue({ labels: manyLabels });
      const pullRequest = tester.createPullRequest({ headRefName: 'choose-fields' });
      const result = await tester.github.selectIssuesAndPullRequests({
        issues: { numbers: [issue, crowded, 99], fields: ['title', 'labels'] },
        pullRequests: { numbers: [pullRequest, 98], fields: ['headRefName'] },
      });
      const withoutLabels = await tester.github.selectIssuesAndPullRequests({
        issues: { numbers: [crowded], fields: ['number'] },
      });
      return { result, withoutLabels, requests: tester.requests() };
    });

    const missing = (message: string) => ({ kind: 'not-found', status: 200, message });
    expect(observed.result).toMatchObject({
      ok: true,
      value: {
        issues: [
          { number: 1, ok: true, item: { title: 'Choose fields', labels: [{ name: 'bug' }] } },
          {
            number: 2,
            ok: false,
            failure: {
              kind: 'incomplete-read',
              message: 'labels: GitHub holds more entries than it returned',
            },
          },
          { number: 99, ok: false, failure: missing('The repository has no issue 99.') },
        ],
        pullRequests: [
          { number: 3, ok: true, item: { headRefName: 'choose-fields' } },
          { number: 98, ok: false, failure: missing('The repository has no pull request 98.') },
        ],
      },
    });
    expect(observed.withoutLabels).toMatchObject({
      ok: true,
      value: { issues: [{ number: 2, ok: true, item: { number: 2 } }] },
    });
    expect(observed.requests).toMatchObject([
      { operation: 'selectIssuesAndPullRequests', api: 'graphql', cost: 1, failure: null },
      { operation: 'selectIssuesAndPullRequests', api: 'graphql', cost: 1, failure: null },
    ]);
  }
);

it(
  'reports the reviews, review requests and checks of a chosen pull request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const number = tester.createPullRequest({ headRefName: 'choose-fields' });
      const head = tester.pushCommit('choose-fields');
      tester.setUser('monalisa', { name: 'Mona Lisa' });
      tester.addReview(number, { author: 'monalisa', state: 'APPROVED', body: 'Good' });
      tester.requestReview(number, 'hubot');
      tester.startCheck(head, 'build');
      tester.completeCheck(head, 'build', { conclusion: 'FAILURE', summary: 'It failed' });
      tester.setCommitStatus(head, 'deploy', { state: 'PENDING' });
      const result = await tester.github.selectIssuesAndPullRequests({
        pullRequests: {
          numbers: [number],
          fields: ['reviewRequests', 'reviews', 'statusCheckRollup'],
        },
      });
      return { head, item: result.ok && result.value.pullRequests[0] };
    });

    const at = '2026-01-01T00:00:00Z';
    expect(observed.item).toEqual({
      number: 1,
      ok: true,
      item: {
        reviewRequests: [
          { requestedReviewer: expect.objectContaining({ __typename: 'User', login: 'hubot' }) },
        ],
        reviews: [
          {
            author: expect.objectContaining({ login: 'monalisa', name: 'Mona Lisa' }),
            commit: { oid: observed.head },
            state: 'APPROVED',
            submittedAt: at,
          },
        ],
        statusCheckRollup: {
          commit: { oid: observed.head },
          contexts: [
            {
              __typename: 'CheckRun',
              completedAt: at,
              conclusion: 'FAILURE',
              detailsUrl: expect.any(String),
              id: expect.any(String),
              name: 'build',
              startedAt: at,
              status: 'COMPLETED',
            },
            {
              __typename: 'StatusContext',
              context: 'deploy',
              id: expect.any(String),
              state: 'PENDING',
              targetUrl: null,
            },
          ],
          state: 'FAILURE',
        },
      },
    });
  }
);

it(
  'reports the tips of named branches and of the default branch with the chosen items',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const pullRequest = tester.createPullRequest({ headRefName: 'choose-fields' });
      const head = tester.pushCommit('choose-fields');
      const result = await tester.github.selectIssuesAndPullRequests({
        pullRequests: { numbers: [pullRequest], fields: ['baseRefOid'] },
        branches: ['choose-fields', 'gone'],
        defaultBranch: true,
      });
      return { head, result, requests: tester.requests().length };
    });

    const value = observed.result.ok && observed.result.value;
    expect(value).toEqual({
      issues: [],
      pullRequests: [{ number: 1, ok: true, item: { baseRefOid: expect.any(String) } }],
      branches: [
        { name: 'choose-fields', oid: observed.head },
        { name: 'gone', oid: null },
      ],
      defaultBranch: { name: 'main', oid: expect.stringMatching(/^[0-9a-f]{40}$/) },
    });
    expect(observed.requests).toBe(1);
  }
);

it(
  'reports the latest hundred base-ref events of a pull request that has more',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const base = tester.pushCommit('base');
      const number = tester.createPullRequest({ headRefName: 'topic', baseRefName: 'main' });
      tester.updatePullRequest(number, { baseRefName: 'base' });
      for (let push = 0; push < 101; push += 1) {
        tester.forceMoveBranch('base', push.toString(16).padStart(40, '0'));
      }
      const quiet = tester.createPullRequest({ headRefName: 'quiet' });
      const read = await tester.github.selectIssuesAndPullRequests({
        pullRequests: { numbers: [number, quiet], fields: ['latestBaseRefEvents'] },
      });
      tester.deleteBranch('base');
      const deleted = await tester.github.selectIssuesAndPullRequests({
        pullRequests: { numbers: [number], fields: ['latestBaseRefEvents'] },
      });
      return { base, read, deleted };
    });

    const pushed = (from: string) => ({
      __typename: 'BaseRefForcePushedEvent',
      beforeCommit: { oid: from },
      ref: { name: 'base', prefix: 'refs/heads/' },
    });
    const moved = Array.from({ length: 100 }, (_, push) =>
      pushed(push.toString(16).padStart(40, '0'))
    );
    expect(observed.read).toMatchObject({
      ok: true,
      value: {
        pullRequests: [
          { ok: true, item: { latestBaseRefEvents: { events: moved, hasEarlier: true } } },
          { ok: true, item: { latestBaseRefEvents: { events: [], hasEarlier: false } } },
        ],
      },
    });
    const after = observed.deleted.ok ? observed.deleted.value.pullRequests[0] : undefined;
    expect(after?.ok && after.item.latestBaseRefEvents.events.at(-1)).toEqual({
      __typename: 'BaseRefDeletedEvent',
      baseRefName: 'base',
    });
  }
);

it(
  'charges a selection by the lists it chooses of each item',
  drivenAdapterIntegrationTests,
  async () => {
    const costs = await runThroughEveryDriver(async (tester) => {
      const numbers = Array.from({ length: 50 }, () => tester.createIssue());
      const chosen = [
        ['number', 'title'],
        ['labels', 'assignees', 'blockedBy'],
        ['labels', 'assignees', 'blockedBy', 'timelineItems'],
      ] as const;
      for (const fields of chosen) {
        await tester.github.selectIssuesAndPullRequests({ issues: { numbers, fields } });
      }
      const pullRequest = tester.createPullRequest({ headRefName: 'charge' });
      await tester.github.selectIssuesAndPullRequests({
        issues: { numbers, fields: ['labels', 'assignees', 'blockedBy', 'timelineItems'] },
        pullRequests: {
          numbers: Array.from({ length: 50 }, () => pullRequest),
          fields: ['reviews', 'statusCheckRollup'],
        },
      });
      return tester.requests().map(({ cost }) => cost);
    });

    expect(costs).toEqual([1, 2, 2, 3]);
  }
);

it.each<[string, readonly number[], readonly ('number' | 'title')[], string]>([
  ['no number', [], ['number'], 'Reading issues and pull requests needs at least one number.'],
  ['no field', [1], [], 'Selecting issues needs at least one field.'],
])(
  'rejects a selection with %s',
  drivenAdapterIntegrationTests,
  async (_, numbers, fields, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const rejection = await tester.github
        .selectIssuesAndPullRequests({ issues: { numbers, fields } })
        .then(() => null, String);
      return { rejection, requests: tester.requests().length };
    });

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: 0 });
  }
);
