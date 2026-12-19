import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { newIssue } from './fixtures/new-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const issueReference = (number: number, title: string, state = 'OPEN') => ({
  __typename: 'Issue',
  id: `I_${number}`,
  number,
  state,
  title,
  url: `https://github.com/octocat/demo/issues/${number}`,
});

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
