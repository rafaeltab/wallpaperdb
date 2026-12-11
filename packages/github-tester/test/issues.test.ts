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

const issueReference = (number: number, title: string, state = 'OPEN') => ({
  __typename: 'Issue',
  id: `I_${number}`,
  number,
  state,
  title,
  url: `https://github.com/octocat/demo/issues/${number}`,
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
  'shows the body, labels, assignees and comment count the DSL gave an issue',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.setLabel('bug', { color: 'd73a4a', description: 'Broken', isDefault: true });
      tester.setUser('hubot', { name: 'Hubot' });
      const number = tester.createIssue({
        title: 'Read <issues> & blockers',
        body: 'Move the reads onto the SDK.',
        author: 'monalisa',
        labels: ['bug', 'ready-for-agent'],
        assignees: ['hubot', 'monalisa'],
        commentCount: 3,
        viewerDidAuthor: false,
      });
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        ...newIssue,
        title: 'Read <issues> & blockers',
        titleHTML: 'Read &lt;issues&gt; &amp; blockers',
        body: 'Move the reads onto the SDK.',
        bodyText: 'Move the reads onto the SDK.',
        bodyHTML: '<p dir="auto">Move the reads onto the SDK.</p>',
        author: {
          __typename: 'User',
          avatarUrl: 'https://avatars.githubusercontent.com/monalisa',
          id: 'U_monalisa',
          login: 'monalisa',
          resourcePath: '/monalisa',
          url: 'https://github.com/monalisa',
        },
        viewerDidAuthor: false,
        comments: { totalCount: 3 },
        labels: [
          {
            color: 'd73a4a',
            createdAt: '2026-01-01T00:00:00Z',
            description: 'Broken',
            id: 'LA_bug',
            isDefault: true,
            name: 'bug',
            resourcePath: '/octocat/demo/labels/bug',
            updatedAt: '2026-01-01T00:00:00Z',
            url: 'https://github.com/octocat/demo/labels/bug',
          },
          {
            color: 'ededed',
            createdAt: '2026-01-01T00:00:00Z',
            description: null,
            id: 'LA_ready-for-agent',
            isDefault: false,
            name: 'ready-for-agent',
            resourcePath: '/octocat/demo/labels/ready-for-agent',
            updatedAt: '2026-01-01T00:00:00Z',
            url: 'https://github.com/octocat/demo/labels/ready-for-agent',
          },
        ],
        assignees: [
          {
            __typename: 'User',
            avatarUrl: 'https://avatars.githubusercontent.com/hubot',
            id: 'U_hubot',
            login: 'hubot',
            name: 'Hubot',
            resourcePath: '/hubot',
            url: 'https://github.com/hubot',
          },
          {
            __typename: 'User',
            avatarUrl: 'https://avatars.githubusercontent.com/monalisa',
            id: 'U_monalisa',
            login: 'monalisa',
            name: null,
            resourcePath: '/monalisa',
            url: 'https://github.com/monalisa',
          },
        ],
      },
    });
  }
);

it(
  'shows the changes the DSL made to an issue, at the time it made them',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ title: 'Use the SDK', labels: ['bug'] });
      tester.advanceTime(90_000);
      tester.updateIssue(number, {
        body: 'Rewritten.',
        labels: ['enhancement'],
        assignees: ['hubot'],
        locked: true,
        activeLockReason: 'RESOLVED',
      });
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        body: 'Rewritten.',
        labels: [{ name: 'enhancement', createdAt: '2026-01-01T00:01:30Z' }],
        assignees: [{ login: 'hubot' }],
        locked: true,
        activeLockReason: 'RESOLVED',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:01:30Z',
      },
    });
    expect(result.ok && result.value.labels).toHaveLength(1);
  }
);

it(
  'describes a label and a user the same way on every issue, whenever the DSL describes them',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ labels: ['bug'], assignees: ['hubot'] });
      tester.advanceTime(60_000);
      tester.setLabel('bug', { color: 'd73a4a' });
      tester.setUser('hubot', { name: 'Hubot' });
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        labels: [
          {
            name: 'bug',
            color: 'd73a4a',
            description: null,
            createdAt: '2026-01-01T00:00:00Z',
            updatedAt: '2026-01-01T00:01:00Z',
          },
        ],
        assignees: [{ login: 'hubot', name: 'Hubot' }],
      },
    });
  }
);

it.each([
  ['completed, unless the DSL gives another reason', {}, 'COMPLETED'],
  ['for the reason the DSL gives', { stateReason: 'NOT_PLANNED' }, 'NOT_PLANNED'],
] as const)(
  'closes an issue as %s',
  drivenAdapterIntegrationTests,
  async (_reason, changes, stateReason) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue();
      tester.advanceTime(5000);
      tester.updateIssue(number, { state: 'CLOSED', ...changes });
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        state: 'CLOSED',
        closed: true,
        closedAt: '2026-01-01T00:00:05Z',
        stateReason,
        updatedAt: '2026-01-01T00:00:05Z',
      },
    });
  }
);

it('reopens a closed issue', drivenAdapterIntegrationTests, async () => {
  const result = await runThroughEveryDriver(async (tester) => {
    const number = tester.createIssue({ state: 'CLOSED' });
    tester.updateIssue(number, { state: 'OPEN' });
    return tester.github.readIssue(number);
  });

  expect(result).toMatchObject({
    ok: true,
    value: { state: 'OPEN', closed: false, closedAt: null, stateReason: 'REOPENED' },
  });
});

it(
  'keeps the time and reason an issue closed when the DSL changes something else',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createIssue({ state: 'CLOSED', stateReason: 'DUPLICATE' });
      tester.advanceTime(5000);
      tester.updateIssue(number, { state: 'CLOSED', title: 'Still closed' });
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        title: 'Still closed',
        closedAt: '2026-01-01T00:00:00Z',
        stateReason: 'DUPLICATE',
        updatedAt: '2026-01-01T00:00:05Z',
      },
    });
  }
);

it(
  'shows the parent and the blocked-by dependencies the DSL set, newest dependency first',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const parent = tester.createIssue({ title: 'Adopt the SDK' });
      const first = tester.createIssue({ title: 'Build the SDK', state: 'CLOSED' });
      const second = tester.createIssue({ title: 'Simulate GitHub' });
      const number = tester.createIssue({ title: 'Use the SDK' });
      tester.setIssueParent(number, parent);
      tester.addBlockedBy(number, first);
      tester.addBlockedBy(number, second);
      tester.addBlockedBy(number, first);
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        number: 4,
        parent: issueReference(1, 'Adopt the SDK'),
        blockedBy: [
          issueReference(3, 'Simulate GitHub'),
          issueReference(2, 'Build the SDK', 'CLOSED'),
        ],
      },
    });
  }
);

it(
  'no longer shows a parent or a dependency the DSL removed',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const parent = tester.createIssue();
      const kept = tester.createIssue({ title: 'Still blocking' });
      const removed = tester.createIssue();
      const number = tester.createIssue();
      tester.setIssueParent(number, parent);
      tester.addBlockedBy(number, kept);
      tester.addBlockedBy(number, removed);
      tester.setIssueParent(number, null);
      tester.removeBlockedBy(number, removed);
      return tester.github.readIssue(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: { parent: null, blockedBy: [issueReference(2, 'Still blocking')] },
    });
  }
);

it(
  'reports an issue the repository does not have as a not-found GraphQL error',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      return tester.github.readIssue(2);
    });

    expect(result).toEqual({
      ok: false,
      failure: {
        kind: 'graphql-errors',
        errors: [
          {
            type: 'NOT_FOUND',
            message: 'Could not resolve to an Issue with the number of 2.',
            path: ['repository', 'issue'],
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
