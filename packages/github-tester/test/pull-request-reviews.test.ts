import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { commit, headTip, octocat } from './fixtures/new-pull-request.js';
import { hubot, openPullRequest, pushedTip } from './helpers/pull-requests.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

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
