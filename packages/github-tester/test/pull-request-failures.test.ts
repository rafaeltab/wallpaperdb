import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { graphqlFacts, openPullRequest, rewrittenTip } from './helpers/pull-requests.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

it(
  'reports a pull request the repository does not have as a not-found GraphQL error',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      return tester.github.readPullRequest(issue);
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to a PullRequest with the number of 1.',
            path: ['repository', 'pullRequest'],
            locations: [{ line: 3, column: 5 }],
            extensions: null,
          },
        ],
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'gives issues and pull requests numbers from one sequence',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const numbers = [
        tester.createIssue(),
        tester.createPullRequest({ headRefName: 'one' }),
        tester.createIssue(),
        tester.createPullRequest({ headRefName: 'two' }),
      ];
      const pullRequestAsIssue = await tester.github.readIssue(numbers[1]);
      return { numbers, pullRequestAsIssue: pullRequestAsIssue.ok };
    });

    expect(result).toEqual({ numbers: [1, 2, 3, 4], pullRequestAsIssue: false });
  }
);

it.each([
  ['labels', { labels: Array.from({ length: 101 }, (_, index) => `label-${index}`) }, undefined],
  ['closingIssuesReferences', {}, 'closingIssues'],
  ['reviews', {}, 'reviews'],
  ['reviewRequests', {}, 'reviewRequests'],
  ['timelineItems', {}, 'baseChanges'],
] as const)(
  'fails the read as a whole when a pull request has more %s than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async (connection, changes, repeated) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issues =
        repeated === 'closingIssues' ? Array.from({ length: 101 }, () => tester.createIssue()) : [];
      const number = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        ...changes,
        closingIssues: issues,
      });
      for (let index = 0; index < 101; index += 1) {
        if (repeated === 'reviews') tester.addReview(number);
        if (repeated === 'reviewRequests') tester.requestReview(number, `reviewer-${index}`);
        if (repeated === 'baseChanges') {
          tester.updatePullRequest(number, { baseRefName: `base-${index}` });
        }
      }
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: `repository.pullRequest.${connection}: GitHub holds more entries than it returned`,
      },
    });
  }
);

it(
  'reads a pull request whose lists hold exactly as many entries as GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        labels: Array.from({ length: 100 }, (_, index) => `label-${index}`),
      });
      return tester.github.readPullRequest(number);
    });

    expect(result.ok && result.value.labels).toHaveLength(100);
  }
);

it.each<[string, (tester: GitHubTester) => void, string]>([
  [
    'change',
    (tester) => tester.updatePullRequest(3, { title: 'Nothing' }),
    'The simulated repository has no pull request #3.',
  ],
  [
    'close',
    (tester) => tester.closePullRequest(3),
    'The simulated repository has no pull request #3.',
  ],
  [
    'merge',
    (tester) => tester.mergePullRequest(3),
    'The simulated repository has no pull request #3.',
  ],
  ['review', (tester) => tester.addReview(3), 'The simulated repository has no pull request #3.'],
  [
    'request a review of',
    (tester) => tester.requestReview(3, 'hubot'),
    'The simulated repository has no pull request #3.',
  ],
  [
    'force-push the base of',
    (tester) => tester.forcePushPullRequestBase(3, rewrittenTip),
    'The simulated repository has no pull request #3.',
  ],
  [
    'delete the base of',
    (tester) => tester.deletePullRequestBase(3),
    'The simulated repository has no pull request #3.',
  ],
])(
  'refuses to %s a pull request the simulated repository does not have',
  drivenAdapterIntegrationTests,
  async (_statement, statement, message) => {
    const rejection = await runThroughEveryDriver(async (tester) => {
      try {
        statement(tester);
        return 'accepted';
      } catch (error) {
        return describeRejection(error);
      }
    });

    expect(rejection).toBe(`RangeError: ${message}`);
  }
);

it.each<[string, (tester: GitHubTester, number: number) => void, string]>([
  [
    'merge a closed pull request',
    (tester, number) => tester.mergePullRequest(number),
    'Pull request #1 is not open.',
  ],
  [
    'close a closed pull request',
    (tester, number) => tester.closePullRequest(number),
    'Pull request #1 is not open.',
  ],
  [
    'link a pull request to an issue the repository does not have',
    (tester, number) => tester.updatePullRequest(number, { closingIssues: [7] }),
    'The simulated repository has no issue #7.',
  ],
])('refuses to %s', drivenAdapterIntegrationTests, async (_statement, statement, message) => {
  const rejection = await runThroughEveryDriver(async (tester) => {
    const number = openPullRequest(tester);
    tester.closePullRequest(number);
    try {
      statement(tester, number);
      return 'accepted';
    } catch (error) {
      return describeRejection(error);
    }
  });

  expect(rejection).toBe(`RangeError: ${message}`);
});

it.each([0, -1, 1.5, Number.NaN])(
  'rejects %s as a pull request number without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (number) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await tester.github.readPullRequest(number).catch(describeRejection),
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({
      rejection: `RangeError: A pull request number is a positive integer, not ${number}.`,
      requests: 0,
    });
  }
);

it(
  'records a pull request read as one GraphQL request that costs a point',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      await tester.github.readPullRequest(openPullRequest(tester));
      return tester.requests();
    });

    expect(requests).toEqual([
      {
        operation: 'readPullRequest',
        api: 'graphql',
        resource: 'graphql',
        cost: 1,
        at: '2026-01-01T00:00:00.000Z',
        failure: null,
      },
    ]);
  }
);

it.each([
  ['unavailable', { kind: 'unavailable' }, { kind: 'unavailable' }],
  [
    'out of secondary rate limit',
    { kind: 'secondary-rate-limit', retryAfterSeconds: 30 },
    { kind: 'secondary-rate-limit', status: 403 },
  ],
  ['answering 502', { kind: 'http-status', status: 502 }, { kind: 'server-error', status: 502 }],
  [
    'reporting a GraphQL error',
    { kind: 'graphql-errors', errors: [{ type: 'FORBIDDEN', message: 'Not allowed.' }] },
    { kind: 'graphql-errors' },
  ],
] as const)(
  'fails a pull request read when GitHub is scripted to be %s',
  drivenAdapterIntegrationTests,
  async (_state, failure, reported) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.failNextRequest(failure, { operation: 'readPullRequest' });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({ ok: false, failure: reported });
  }
);
