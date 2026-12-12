import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { newIssue } from './fixtures/new-issue.js';
import { headTip, newPullRequest } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const graphqlFacts = (used: number) => ({
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 5000 - used,
    used,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: 1,
  },
  scopes: ['repo', 'project'],
});

const notFound = (kind: string, number: number, alias: string, line: number) => ({
  type: 'NOT_FOUND',
  message: `Could not resolve to ${kind} with the number of ${number}.`,
  path: ['repository', alias],
  locations: [{ line, column: 5 }],
  extensions: null,
});

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const manyLabels = Array.from({ length: 101 }, (_, index) => `label-${index}`);

it(
  'reads many pull requests in one request and reports a missing one without hiding the others',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.createPullRequest({
        headRefName: 'use-the-sdk',
        headRefOid: headTip,
        title: 'Use the SDK',
      });
      tester.createPullRequest({ headRefName: 'simulate-github', isDraft: true });
      const result = await tester.github.readPullRequests([2, 9, 1]);
      return { result, requests: tester.requests().map(({ operation }) => operation) };
    });

    expect(observed.requests).toEqual(['readPullRequests']);
    expect(observed.result).toEqual({
      ok: true,
      value: [
        {
          number: 2,
          pullRequest: expect.objectContaining({ headRefName: 'simulate-github', isDraft: true }),
        },
        { number: 9, pullRequest: null },
        { number: 1, pullRequest: newPullRequest },
      ],
      ...graphqlFacts(1),
    });
  }
);

it(
  'reads issues and pull requests together in one request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const pullRequest = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        headRefOid: headTip,
        title: 'Use the SDK',
      });
      const issue = tester.createIssue({ title: 'Simulate GitHub' });
      const result = await tester.github.readIssuesAndPullRequests({
        issues: [issue],
        pullRequests: [pullRequest],
      });
      return { result, requests: tester.requests() };
    });

    expect(observed.result).toEqual({
      ok: true,
      value: {
        issues: [{ number: 2, issue: expect.objectContaining({ title: 'Simulate GitHub' }) }],
        pullRequests: [{ number: 1, pullRequest: newPullRequest }],
      },
      ...graphqlFacts(1),
    });
    expect(observed.requests).toMatchObject([
      { operation: 'readIssuesAndPullRequests', api: 'graphql', cost: 1, failure: null },
    ]);
  }
);

it(
  'finds an issue only among the issues and a pull request only among the pull requests',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ title: 'Use the SDK' });
      const pullRequest = tester.createPullRequest({ headRefName: 'use-the-sdk' });
      return tester.github.readIssuesAndPullRequests({
        issues: [pullRequest, issue, 9],
        pullRequests: [issue, pullRequest],
      });
    });

    expect(result).toEqual({
      ok: true,
      value: {
        issues: [
          { number: 2, issue: null },
          { number: 1, issue: newIssue },
          { number: 9, issue: null },
        ],
        pullRequests: [
          { number: 1, pullRequest: null },
          { number: 2, pullRequest: expect.objectContaining({ headRefName: 'use-the-sdk' }) },
        ],
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'lists the error for each missing item, issues first, before the errors GitHub was scripted to report',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'FORBIDDEN', message: 'Not allowed.', path: ['repository', 'issue1'] }],
      });
      return tester.github.readIssuesAndPullRequests({ issues: [8, 1], pullRequests: [1, 9] });
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          notFound('an Issue', 8, 'issue0', 3),
          notFound('a PullRequest', 1, 'pullRequest0', 9),
          notFound('a PullRequest', 9, 'pullRequest1', 12),
          {
            type: 'FORBIDDEN',
            message: 'Not allowed.',
            path: ['repository', 'issue1'],
            locations: null,
            extensions: null,
          },
        ],
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'reads issues and pull requests when the only error GitHub was scripted to report calls a pull request missing',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const pullRequest = tester.createPullRequest({ headRefName: 'use-the-sdk' });
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'NOT_FOUND', message: 'Gone.', path: ['repository', 'pullRequest0'] }],
      });
      return tester.github.readIssuesAndPullRequests({ pullRequests: [pullRequest] });
    });

    expect(result).toMatchObject({
      ok: true,
      value: { issues: [], pullRequests: [{ number: 1, pullRequest: { number: 1 } }] },
    });
  }
);

it(
  'fails a read of issues and pull requests as a whole when one has a list longer than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ labels: manyLabels });
      const pullRequest = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        labels: manyLabels,
      });
      return tester.github.readIssuesAndPullRequests({
        issues: [9, issue],
        pullRequests: [pullRequest],
      });
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repository.issue1.labels: GitHub holds more entries than it returned; repository.pullRequest0.labels: GitHub holds more entries than it returned',
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'fails a read of many pull requests as a whole when GitHub is scripted to refuse it',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createPullRequest({ headRefName: 'use-the-sdk' });
      tester.failNextRequest(
        { kind: 'http-status', status: 404 },
        { operation: 'readPullRequests' }
      );
      return tester.github.readPullRequests([number]);
    });

    expect(result).toMatchObject({ ok: false, failure: { kind: 'not-found', status: 404 } });
    expect(result).not.toHaveProperty('value');
  }
);

it.each([
  [0, 24, 1],
  [0, 25, 2],
  [10, 10, 1],
  [12, 16, 2],
  [20, 30, 3],
])(
  'charges a read of %i issues and %i pull requests %i points, as GitHub does',
  drivenAdapterIntegrationTests,
  async (issues, pullRequests, cost) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const result = await tester.github.readIssuesAndPullRequests({
        issues: Array.from({ length: issues }, () => tester.createIssue()),
        pullRequests: Array.from({ length: pullRequests }, (_, index) =>
          tester.createPullRequest({ headRefName: `branch-${index}` })
        ),
      });
      return { ok: result.ok, quota: result.quota, requests: tester.requests() };
    });

    expect(observed.ok).toBe(true);
    expect(observed.quota).toMatchObject({ used: cost, remaining: 5000 - cost, graphqlCost: cost });
    expect(observed.requests).toMatchObject([{ operation: 'readIssuesAndPullRequests', cost }]);
  }
);

it.each<[string, (github: GitHubTester['github']) => Promise<unknown>, string]>([
  [
    'no pull request number',
    (github) => github.readPullRequests([]),
    'Reading pull requests needs at least one pull request number.',
  ],
  [
    'an invalid pull request number',
    (github) => github.readPullRequests([1, 0]),
    'A pull request number is a positive integer, not 0.',
  ],
  [
    'no number at all',
    (github) => github.readIssuesAndPullRequests({}),
    'Reading issues and pull requests needs at least one number.',
  ],
  [
    'an invalid issue number beside a pull request',
    (github) => github.readIssuesAndPullRequests({ issues: [1.5], pullRequests: [1] }),
    'An issue number is a positive integer, not 1.5.',
  ],
  [
    'an invalid pull request number beside an issue',
    (github) => github.readIssuesAndPullRequests({ issues: [1], pullRequests: [-2] }),
    'A pull request number is a positive integer, not -2.',
  ],
])(
  'rejects a read of many given %s, without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (_given, read, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await read(tester.github).catch(describeRejection),
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: 0 });
  }
);
