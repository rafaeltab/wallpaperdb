import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import {
  branch,
  commit,
  headTip,
  mainTip,
  newPullRequest,
  octocat,
} from './fixtures/new-pull-request.js';
import {
  graphqlFacts,
  hubot,
  openPullRequest,
  pushedTip,
  rewrittenTip,
} from './helpers/pull-requests.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'reads every field of a new pull request through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) =>
      tester.github.readPullRequest(openPullRequest(tester))
    );

    expect(result).toEqual({ ok: true, value: newPullRequest, ...graphqlFacts(1) });
  }
);

it(
  'shows the body, labels, author and draft state the DSL gave a pull request',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.setLabel('bug', { color: 'd73a4a', description: 'Broken', isDefault: true });
      const number = tester.createPullRequest({
        headRefName: 'read-<pull requests>',
        title: 'Read <pull requests> & reviews',
        body: 'Move the reads onto the SDK.',
        author: 'hubot',
        labels: ['bug'],
        isDraft: true,
        viewerDidAuthor: false,
        additions: 12,
      });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        title: 'Read <pull requests> & reviews',
        titleHTML: 'Read &lt;pull requests&gt; &amp; reviews',
        body: 'Move the reads onto the SDK.',
        bodyText: 'Move the reads onto the SDK.',
        bodyHTML: '<p dir="auto">Move the reads onto the SDK.</p>',
        author: hubot,
        isDraft: true,
        viewerDidAuthor: false,
        additions: 12,
        headRefName: 'read-<pull requests>',
        viewerMergeBodyText: 'Read <pull requests> & reviews',
        viewerMergeHeadlineText: 'Merge pull request #1 from octocat/read-<pull requests>',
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
        ],
      },
    });
  }
);

it(
  'gives a head branch the repository does not have a commit of its own',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const first = tester.createPullRequest({ headRefName: 'one' });
      const second = tester.createPullRequest({ headRefName: 'two' });
      return tester.github.readPullRequests([first, second]);
    });

    const [one, two] = result.ok ? result.value.map(({ pullRequest }) => pullRequest) : [];
    expect(one?.headRefOid).toMatch(/^[0-9a-f]{40}$/);
    expect(one?.headRef?.target?.oid).toBe(one?.headRefOid);
    expect(two?.headRefOid).not.toBe(one?.headRefOid);
  }
);

it(
  'shows a draft made ready and the other changes the DSL made, at the time it made them',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = tester.createPullRequest({ headRefName: 'use-the-sdk', isDraft: true });
      tester.advanceTime(90_000);
      tester.updatePullRequest(number, {
        isDraft: false,
        title: 'Ready',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        labels: ['enhancement'],
      });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        isDraft: false,
        title: 'Ready',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        labels: [{ name: 'enhancement' }],
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-01T00:01:30Z',
      },
    });
  }
);

it(
  'moves the head of a pull request to the commit the DSL names',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.updatePullRequest(number, { headRefOid: pushedTip });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: { headRefOid: pushedTip, headRef: branch('use-the-sdk', pushedTip) },
    });
  }
);

it(
  'changes the base of a pull request and records the change',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const below = openPullRequest(tester, 'below');
      const number = tester.createPullRequest({ headRefName: 'above' });
      tester.advanceTime(60_000);
      tester.updatePullRequest(number, { baseRefName: 'below' });
      tester.updatePullRequest(number, { baseRefName: 'below' });
      return { below, read: await tester.github.readPullRequest(number) };
    });

    expect(result.read).toMatchObject({
      ok: true,
      value: {
        baseRefName: 'below',
        baseRefOid: headTip,
        baseRef: branch('below', headTip),
        timelineItems: [
          {
            __typename: 'BaseRefChangedEvent',
            actor: octocat,
            createdAt: '2026-01-01T00:01:00Z',
            currentRefName: 'below',
            databaseId: 1,
            id: 'BRCE_1',
            previousRefName: 'main',
          },
        ],
      },
    });
  }
);

it(
  'shows the base commit the DSL names until the base changes',
  drivenAdapterIntegrationTests,
  async () => {
    const earlier = 'b'.repeat(40);

    const observed = await runThroughEveryDriver(async (tester) => {
      const newBase = tester.pushCommit('new-base');
      tester.createPullRequest({ headRefName: 'topic', baseRefOid: earlier });
      const opened = await tester.github.readPullRequest(1);
      tester.updatePullRequest(1, { baseRefName: 'new-base' });
      return { newBase, opened, changed: await tester.github.readPullRequest(1) };
    });

    expect(observed.opened).toMatchObject({
      ok: true,
      value: { baseRefOid: earlier, timelineItems: [] },
    });
    expect(observed.changed).toMatchObject({ ok: true, value: { baseRefOid: observed.newBase } });
  }
);

it(
  'records a force push of the base on every open pull request with that base',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const closed = tester.createPullRequest({ headRefName: 'closed' });
      tester.closePullRequest(closed);
      const first = tester.createPullRequest({ headRefName: 'first' });
      const second = tester.createPullRequest({ headRefName: 'second' });
      const elsewhere = tester.createPullRequest({ headRefName: 'third', baseRefName: 'first' });
      tester.advanceTime(60_000);
      tester.forceMoveBranch('main', rewrittenTip);
      return tester.github.readPullRequests([first, second, closed, elsewhere]);
    });

    const forcePushed = (id: number) => ({
      __typename: 'BaseRefForcePushedEvent',
      actor: octocat,
      afterCommit: commit(rewrittenTip),
      beforeCommit: commit(mainTip),
      createdAt: '2026-01-01T00:01:00Z',
      id: `BRFPE_${id}`,
      ref: branch('main', rewrittenTip),
    });
    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          pullRequest: {
            baseRefOid: rewrittenTip,
            baseRef: branch('main', rewrittenTip),
            timelineItems: [forcePushed(1)],
            updatedAt: '2026-01-01T00:01:00Z',
          },
        },
        { pullRequest: { baseRefOid: rewrittenTip, timelineItems: [forcePushed(2)] } },
        { pullRequest: { baseRefOid: mainTip, timelineItems: [], state: 'CLOSED' } },
        { pullRequest: { baseRefName: 'first', timelineItems: [] } },
      ],
    });
  }
);

it(
  'closes a pull request whose base branch the DSL deletes, and records the deletion',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const below = tester.createPullRequest({ headRefName: 'below', headRefOid: headTip });
      const above = tester.createPullRequest({ headRefName: 'above', baseRefName: 'below' });
      tester.advanceTime(60_000);
      tester.deleteBranch('below');
      return tester.github.readPullRequests([above, below]);
    });

    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          pullRequest: {
            state: 'CLOSED',
            closed: true,
            closedAt: '2026-01-01T00:01:00Z',
            merged: false,
            baseRef: null,
            baseRefName: 'below',
            baseRefOid: headTip,
            timelineItems: [
              {
                __typename: 'BaseRefDeletedEvent',
                actor: octocat,
                baseRefName: 'below',
                createdAt: '2026-01-01T00:01:00Z',
                id: 'BRDE_1',
              },
            ],
          },
        },
        {
          pullRequest: {
            state: 'CLOSED',
            headRef: null,
            headRefName: 'below',
            headRefOid: headTip,
            timelineItems: [],
          },
        },
      ],
    });
  }
);

it('closes a pull request', drivenAdapterIntegrationTests, async () => {
  const result = await runThroughEveryDriver(async (tester) => {
    const number = openPullRequest(tester);
    tester.advanceTime(60_000);
    tester.closePullRequest(number);
    tester.updatePullRequest(number, { viewerCanReopen: true });
    return tester.github.readPullRequest(number);
  });

  expect(result).toMatchObject({
    ok: true,
    value: {
      state: 'CLOSED',
      closed: true,
      closedAt: '2026-01-01T00:01:00Z',
      merged: false,
      mergedAt: null,
      mergedBy: null,
      mergeCommit: null,
      viewerCanReopen: true,
      updatedAt: '2026-01-01T00:01:00Z',
    },
  });
});

it(
  'merges a pull request with a merge commit at the tip of its base',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.advanceTime(60_000);
      tester.mergePullRequest(number, { by: 'hubot' });
      const merged = await tester.github.readPullRequest(number);
      return { merged, repository: await tester.github.readRepository() };
    });

    const { merged } = result;
    const mergeCommit = merged.ok ? merged.value.mergeCommit : null;
    expect(mergeCommit?.oid).toMatch(/^[0-9a-f]{40}$/);
    expect(merged).toMatchObject({
      ok: true,
      value: {
        state: 'MERGED',
        closed: true,
        closedAt: '2026-01-01T00:01:00Z',
        merged: true,
        mergedAt: '2026-01-01T00:01:00Z',
        mergedBy: hubot,
        mergeCommit: commit(mergeCommit?.oid ?? ''),
        headRefOid: headTip,
        baseRefOid: mainTip,
        baseRef: branch('main', mergeCommit?.oid ?? ''),
      },
    });
    expect(result.repository).toMatchObject({
      ok: true,
      value: { defaultBranchRef: branch('main', mergeCommit?.oid ?? '') },
    });
  }
);

it(
  'keeps the head a pull request had when it closed, wherever its branch moves afterwards',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const merged = openPullRequest(tester);
      tester.mergePullRequest(merged);
      const reopened = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        headRefOid: pushedTip,
      });
      return tester.github.readPullRequests([merged, reopened]);
    });

    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          pullRequest: {
            mergedBy: octocat,
            headRefOid: headTip,
            headRef: branch('use-the-sdk', pushedTip),
          },
        },
        { pullRequest: { headRefOid: pushedTip } },
      ],
    });
  }
);

it(
  'merges a pull request with the merge commit a scenario names',
  drivenAdapterIntegrationTests,
  async () => {
    const landed = 'd'.repeat(40);
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.mergePullRequest(number, { commit: landed });
      const merged = await tester.github.readPullRequest(number);
      return { merged, relation: await tester.github.readCommitRelation(landed, 'main') };
    });

    expect(result).toMatchObject({
      merged: { value: { state: 'MERGED', mergeCommit: commit(landed) } },
      relation: { value: { status: 'identical' } },
    });
  }
);

it(
  'shows the issues a pull request closes, as they are now',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const kept = tester.createIssue({ title: 'Use the SDK' });
      const dropped = tester.createIssue({ title: 'Simulate GitHub' });
      const number = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        closingIssues: [kept, dropped],
        mentionedIssues: [dropped],
      });
      tester.updatePullRequest(number, { closingIssues: [kept] });
      tester.updateIssue(kept, { title: 'Use the SDK everywhere', state: 'CLOSED' });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        closingIssuesReferences: [
          {
            __typename: 'Issue',
            id: 'I_1',
            number: 1,
            state: 'CLOSED',
            title: 'Use the SDK everywhere',
            url: 'https://github.com/octocat/demo/issues/1',
          },
        ],
      },
    });
  }
);
