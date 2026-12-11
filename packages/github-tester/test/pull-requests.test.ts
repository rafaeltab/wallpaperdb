import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import {
  branch,
  commit,
  headTip,
  mainTip,
  newPullRequest,
  octocat,
} from './fixtures/new-pull-request.js';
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

const pushedTip = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const rewrittenTip = 'cccccccccccccccccccccccccccccccccccccccc';

const hubot = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/hubot',
  id: 'U_hubot',
  login: 'hubot',
  resourcePath: '/hubot',
  url: 'https://github.com/hubot',
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

const openPullRequest = (tester: GitHubTester, headRefName = 'use-the-sdk') =>
  tester.createPullRequest({ headRefName, headRefOid: headTip, title: 'Use the SDK' });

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
      tester.forcePushPullRequestBase(first, rewrittenTip);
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
      tester.deletePullRequestBase(above);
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

it(
  'shows a review with every field and the commit it reviewed',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.setUser('hubot', { name: 'Hubot' });
      const number = openPullRequest(tester);
      tester.advanceTime(60_000);
      tester.addReview(number, { author: 'hubot', state: 'APPROVED', body: 'Reads <well>.' });
      tester.updatePullRequest(number, { headRefOid: pushedTip });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        headRefOid: pushedTip,
        reviewDecision: 'APPROVED',
        reviews: [
          {
            author: { ...hubot, name: 'Hubot' },
            authorAssociation: 'COLLABORATOR',
            authorCanPushToRepository: true,
            body: 'Reads <well>.',
            bodyHTML: '<p dir="auto">Reads &lt;well&gt;.</p>',
            bodyText: 'Reads <well>.',
            commit: commit(headTip),
            copilotCodeReviewEffort: null,
            createdAt: '2026-01-01T00:01:00Z',
            createdViaEmail: false,
            fullDatabaseId: '1',
            id: 'PRR_1',
            includesCreatedEdit: false,
            isCopilotCodeReview: false,
            isMinimized: false,
            lastEditedAt: null,
            minimizedReason: null,
            publishedAt: '2026-01-01T00:01:00Z',
            resourcePath: '/octocat/demo/pull/1#pullrequestreview-1',
            state: 'APPROVED',
            submittedAt: '2026-01-01T00:01:00Z',
            updatedAt: '2026-01-01T00:01:00Z',
            url: 'https://github.com/octocat/demo/pull/1#pullrequestreview-1',
            viewerCanDelete: false,
            viewerCanMinimize: true,
            viewerCanReact: true,
            viewerCanUnminimize: true,
            viewerCanUpdate: false,
            viewerCannotUpdateReasons: [],
            viewerDidAuthor: false,
          },
        ],
      },
    });
  }
);

it(
  'reviews as the repository owner, with a comment, unless the DSL says otherwise',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.addReview(number);
      tester.addReview(number, { state: 'PENDING' });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        reviewDecision: null,
        reviews: [
          {
            author: { ...octocat, name: null },
            authorAssociation: 'OWNER',
            body: '',
            bodyHTML: '',
            state: 'COMMENTED',
            viewerCanDelete: true,
            viewerCanUpdate: true,
            viewerDidAuthor: true,
          },
          { state: 'PENDING', submittedAt: null, publishedAt: null },
        ],
      },
    });
  }
);

it.each<
  [
    string,
    readonly ['hubot' | 'monalisa', 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED'][],
    string | null,
  ]
>([
  ['an approval', [['hubot', 'APPROVED']], 'APPROVED'],
  [
    'a request for changes beside an approval',
    [
      ['hubot', 'CHANGES_REQUESTED'],
      ['monalisa', 'APPROVED'],
    ],
    'CHANGES_REQUESTED',
  ],
  [
    'an approval by the reviewer who had requested changes',
    [
      ['hubot', 'CHANGES_REQUESTED'],
      ['hubot', 'APPROVED'],
    ],
    'APPROVED',
  ],
  [
    'a dismissed approval',
    [
      ['hubot', 'APPROVED'],
      ['hubot', 'DISMISSED'],
    ],
    null,
  ],
])(
  'reaches the review decision GitHub reaches from %s',
  drivenAdapterIntegrationTests,
  async (_reviews, reviews, decision) => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      for (const [author, state] of reviews) tester.addReview(number, { author, state });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({ ok: true, value: { reviewDecision: decision } });
  }
);

it(
  'keeps the review decision the DSL set, whatever the reviews say',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const number = openPullRequest(tester);
      tester.updatePullRequest(number, { reviewDecision: 'REVIEW_REQUIRED' });
      tester.addReview(number, { author: 'hubot', state: 'APPROVED' });
      return tester.github.readPullRequest(number);
    });

    expect(result).toMatchObject({ ok: true, value: { reviewDecision: 'REVIEW_REQUIRED' } });
  }
);

it(
  'shows a review request until the requested reviewer reviews',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.setUser('hubot', { name: 'Hubot' });
      const number = openPullRequest(tester);
      tester.requestReview(number, 'hubot');
      tester.requestReview(number, 'monalisa');
      tester.requestReview(number, 'hubot');
      const requested = await tester.github.readPullRequest(number);
      tester.addReview(number, { author: 'hubot' });
      const reviewed = await tester.github.readPullRequest(number);
      return { requested, reviewed };
    });

    const monalisa = {
      asCodeOwner: false,
      databaseId: 2,
      id: 'RR_2',
      requestedReviewer: {
        __typename: 'User',
        avatarUrl: 'https://avatars.githubusercontent.com/monalisa',
        id: 'U_monalisa',
        login: 'monalisa',
        name: null,
        resourcePath: '/monalisa',
        url: 'https://github.com/monalisa',
      },
    };
    expect(observed.requested).toMatchObject({
      ok: true,
      value: {
        reviewRequests: [
          {
            asCodeOwner: false,
            databaseId: 1,
            id: 'RR_1',
            requestedReviewer: { ...hubot, name: 'Hubot' },
          },
          monalisa,
        ],
      },
    });
    expect(observed.reviewed).toMatchObject({ ok: true, value: { reviewRequests: [monalisa] } });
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
