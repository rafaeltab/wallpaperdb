import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { newIssue } from './fixtures/new-issue.js';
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

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

it(
  'reads every field of a new issue through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ title: 'Use the SDK' });
      return tester.github.readIssue(number);
    });

    expect(result).toEqual({ ok: true, value: newIssue, ...graphqlFacts(1) });
  }
);

it(
  'reports an issue the repository does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      return tester.github.readIssue(2);
    });

    expect(result).toEqual({
      ok: false,
      failure: { kind: 'not-found', status: 200, message: 'The repository has no issue 2.' },
      ...graphqlFacts(1),
    });
  }
);

it(
  'lists the error for a missing issue before the errors GitHub was scripted to report',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'SERVICE_UNAVAILABLE', message: 'Something went wrong' }],
      });
      return tester.github.readIssue(7);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          { type: 'NOT_FOUND', path: ['repository', 'issue'] },
          { type: 'SERVICE_UNAVAILABLE', message: 'Something went wrong' },
        ],
      },
    });
  }
);

it(
  'reads an issue when the only error GitHub was scripted to report calls it missing',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ title: 'Use the SDK' });
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to an Issue with the number of 1.',
            path: ['repository', 'issue'],
          },
        ],
      });
      return tester.github.readIssue(number);
    });

    expect(result).toEqual({ ok: true, value: newIssue, ...graphqlFacts(1) });
  }
);

it.each([
  ['labels', { labels: Array.from({ length: 101 }, (_, index) => `label-${index}`) }],
  ['assignees', { assignees: Array.from({ length: 101 }, (_, index) => `user-${index}`) }],
] as const)(
  'fails the read as a whole when an issue has more %s than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async (connection, changes) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue(changes);
      return tester.github.readIssue(number);
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: `repository.issue.${connection}: GitHub holds more entries than it returned`,
      },
      ...graphqlFacts(1),
    });
  }
);

it(
  'fails the read as a whole when an issue has more blockers than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ labels: Array.from({ length: 101 }, (_, i) => `l${i}`) });
      for (let blocker = 0; blocker < 101; blocker += 1) {
        tester.addBlockedBy(number, tester.createIssue());
      }
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repository.issue.blockedBy: GitHub holds more entries than it returned; repository.issue.labels: GitHub holds more entries than it returned',
      },
    });
  }
);

it(
  'reads an issue whose lists hold exactly as many entries as GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({
        labels: Array.from({ length: 100 }, (_, index) => `label-${index}`),
      });
      return tester.github.readIssue(number);
    });

    expect(result.ok && result.value.labels).toHaveLength(100);
  }
);

it.each([
  ['change', (tester) => tester.updateIssue(3, { title: 'Nothing' })],
  ['give a parent to', (tester) => tester.setIssueParent(3, 1)],
  ['make a parent of', (tester) => tester.setIssueParent(1, 3)],
  ['block', (tester) => tester.addBlockedBy(3, 1)],
  ['block an issue with', (tester) => tester.addBlockedBy(1, 3)],
  ['unblock', (tester) => tester.removeBlockedBy(3, 1)],
] as [string, (tester: Parameters<Parameters<typeof runThroughEveryDriver>[0]>[0]) => void][])(
  'refuses to %s an issue the repository does not have',
  drivenAdapterIntegrationTests,
  async (_action, act) => {
    const refusal = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      try {
        act(tester);
        return 'accepted';
      } catch (error) {
        return describeRejection(error);
      }
    });

    expect(refusal).toBe('RangeError: The simulated repository has no issue #3.');
  }
);

it.each([0, -1, 2.5])(
  'rejects %s as an issue number without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (number) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const rejection = await tester.github.readIssue(number).catch(describeRejection);
      return { rejection, requests: tester.requests() };
    });

    expect(observed).toEqual({
      rejection: `RangeError: An issue number is a positive integer, not ${number}.`,
      requests: [],
    });
  }
);

it(
  'records an issue read as one GraphQL request that costs a point',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      await tester.github.readIssue(tester.createIssue());
      return tester.requests();
    });

    expect(requests).toEqual([
      {
        operation: 'readIssue',
        api: 'graphql',
        resource: 'graphql',
        cost: 1,
        at: '2026-01-01T00:00:00.000Z',
        failure: null,
      },
    ]);
  }
);

it(
  'reads many issues in one request and reports a missing one without hiding the others',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.createIssue({ title: 'Use the SDK' });
      tester.createIssue({ title: 'Simulate GitHub', state: 'CLOSED' });
      const result = await tester.github.readIssues([2, 9, 1]);
      return { result, requests: tester.requests().map(({ operation }) => operation) };
    });

    expect(observed.requests).toEqual(['readIssues']);
    expect(observed.result).toEqual({
      ok: true,
      value: [
        { number: 2, issue: expect.objectContaining({ title: 'Simulate GitHub', closed: true }) },
        { number: 9, issue: null },
        { number: 1, issue: newIssue },
      ],
      ...graphqlFacts(1),
    });
  }
);

it(
  'fails a read of many issues as a whole when one has more labels than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      tester.createIssue({ labels: Array.from({ length: 101 }, (_, index) => `label-${index}`) });
      return tester.github.readIssues([1, 3, 2]);
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: 'repository.issue2.labels: GitHub holds more entries than it returned',
      },
      ...graphqlFacts(1),
    });
  }
);

it.each([
  [20, 1],
  [25, 2],
  [42, 3],
])(
  'charges a read of %i issues %i points, as GitHub does',
  drivenAdapterIntegrationTests,
  async (issues, cost) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const numbers = Array.from({ length: issues }, () => tester.createIssue());
      const result = await tester.github.readIssues(numbers);
      return { quota: result.quota, requests: tester.requests() };
    });

    expect(observed.quota).toMatchObject({ used: cost, remaining: 5000 - cost, graphqlCost: cost });
    expect(observed.requests).toMatchObject([{ operation: 'readIssues', cost }]);
  }
);

it(
  'fails a read of many issues as a whole when GitHub is scripted to refuse it',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      tester.failNextRequest({ kind: 'http-status', status: 404 }, { operation: 'readIssues' });
      return tester.github.readIssues([1]);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'not-found', status: 404, message: 'Not Found' },
    });
  }
);

it(
  'lists the error for each missing issue of a read of many before the errors GitHub was scripted to report',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [{ type: 'INTERNAL', message: 'Something went wrong' }],
      });
      return tester.github.readIssues([8, 1, 9]);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to an Issue with the number of 8.',
            path: ['repository', 'issue0'],
            locations: [{ line: 3, column: 5 }],
          },
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to an Issue with the number of 9.',
            path: ['repository', 'issue2'],
            locations: [{ line: 9, column: 5 }],
          },
          { type: 'INTERNAL', message: 'Something went wrong' },
        ],
      },
    });
    expect(result).not.toHaveProperty('value');
  }
);

it(
  'reads many issues when the only error GitHub was scripted to report calls one of them missing',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue({ title: 'Use the SDK' });
      tester.failNextRequest({
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to an Issue with the number of 1.',
            path: ['repository', 'issue0'],
          },
        ],
      });
      return tester.github.readIssues([1, 9]);
    });

    expect(result).toEqual({
      ok: true,
      value: [
        { number: 1, issue: newIssue },
        { number: 9, issue: null },
      ],
      ...graphqlFacts(1),
    });
  }
);

it(
  'fails a read of many issues as incomplete when one is missing and another has more labels than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue({ labels: Array.from({ length: 101 }, (_, index) => `label-${index}`) });
      return tester.github.readIssues([9, 1]);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: 'repository.issue1.labels: GitHub holds more entries than it returned',
      },
    });
  }
);

it.each([
  ['no issue number', [], 'Reading issues needs at least one issue number.'],
  [
    'a number that is not an issue number',
    [1, -2],
    'An issue number is a positive integer, not -2.',
  ],
])(
  'rejects a read of many issues given %s without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async (_case, numbers, message) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const rejection = await tester.github.readIssues(numbers).catch(describeRejection);
      return { rejection, requests: tester.requests() };
    });

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  }
);

it(
  'gives an issue and a pull request the numbers a scenario names and counts on from the highest',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const numbers = [
        tester.createIssue({ number: 577 }),
        tester.createPullRequest({ number: 12, headRefName: 'numbered' }),
        tester.createIssue(),
      ];
      const read = await tester.github.readIssues([577, 578]);
      const rejections = [12, 0, 1.5].map((number) => {
        try {
          return tester.createIssue({ number });
        } catch (error) {
          return String(error);
        }
      });
      return {
        numbers,
        titles: read.ok && read.value.map(({ issue }) => issue?.title),
        rejections,
      };
    });

    expect(observed).toEqual({
      numbers: [577, 12, 578],
      titles: ['Issue 577', 'Issue 578'],
      rejections: [12, 0, 1.5].map(
        (number) => `RangeError: GitHub cannot give an issue or pull request the number ${number}.`
      ),
    });
  }
);
