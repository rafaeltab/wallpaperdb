import type { GitHubFailure, RestPullRequest } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import {
  type GitHubTester,
  httpDriver,
  runThroughEveryDriver,
  startGitHubTester,
} from '../src/index.js';
import { branch, headTip, mainTip } from './fixtures/new-pull-request.js';
import { restUser } from './fixtures/rest-issue.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const repository = 'https://api.github.com/repos/octocat/demo';
const web = 'https://github.com/octocat/demo';
const octocat = restUser('octocat', 525996631);

const coreFacts = {
  quota: {
    resource: 'core',
    limit: 5000,
    remaining: 4999,
    used: 1,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: null,
  },
  scopes: ['repo', 'project'],
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** Opens pull request #1 on `main` beside a branch `below` it can be based on instead. */
function openPullRequest(tester: GitHubTester) {
  const number = tester.createPullRequest({
    headRefName: 'use-the-sdk',
    headRefOid: headTip,
    title: 'Use the SDK',
  });
  return { number, below: tester.pushCommit('below') };
}

function invalidBase(message: string): GitHubFailure {
  return {
    kind: 'validation-rejected',
    status: 422,
    message: 'Validation Failed',
    errors: [{ resource: 'PullRequest', field: 'base', code: 'invalid', message, value: null }],
  };
}

it(
  'changes the base of a pull request and answers with every field of the pull request through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const { number, below } = openPullRequest(tester);
      tester.advanceTime(60_000);
      return { below, result: await tester.github.changePullRequestBase(number, 'below') };
    });

    const expected: RestPullRequest = {
      active_lock_reason: null,
      additions: 0,
      assignees: [],
      author_association: 'OWNER',
      base: { label: 'octocat:below', ref: 'below', sha: observed.below, user: octocat },
      body: null,
      changed_files: 0,
      closed_at: null,
      comments: 0,
      comments_url: `${repository}/issues/1/comments`,
      commits: 2,
      commits_url: `${repository}/pulls/1/commits`,
      created_at: '2026-01-01T00:00:00Z',
      deletions: 0,
      diff_url: `${web}/pull/1.diff`,
      draft: false,
      head: { label: 'octocat:use-the-sdk', ref: 'use-the-sdk', sha: headTip, user: octocat },
      html_url: `${web}/pull/1`,
      id: 1001,
      issue_url: `${repository}/issues/1`,
      labels: [],
      locked: false,
      maintainer_can_modify: false,
      merge_commit_sha: expect.stringMatching(/^[0-9a-f]{40}$/),
      mergeable: true,
      mergeable_state: 'clean',
      merged: false,
      merged_at: null,
      merged_by: null,
      node_id: 'PR_1',
      number: 1,
      patch_url: `${web}/pull/1.patch`,
      rebaseable: false,
      requested_reviewers: [],
      review_comment_url: `${repository}/pulls/comments{/number}`,
      review_comments: 0,
      review_comments_url: `${repository}/pulls/1/comments`,
      state: 'open',
      statuses_url: `${repository}/statuses/${headTip}`,
      title: 'Use the SDK',
      updated_at: '2026-01-01T00:01:00Z',
      url: `${repository}/pulls/1`,
      user: octocat,
    };
    expect(observed.result).toEqual({ ok: true, value: expected, ...coreFacts });
  }
);

it(
  'shows the new base and the change of base to a later read of the pull request',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const { number, below } = openPullRequest(tester);
      tester.advanceTime(60_000);
      await tester.github.changePullRequestBase(number, 'below');
      return { below, read: await tester.github.readPullRequest(number) };
    });

    expect(observed.read).toMatchObject({
      ok: true,
      value: {
        baseRefName: 'below',
        baseRefOid: observed.below,
        baseRef: branch('below', observed.below),
        updatedAt: '2026-01-01T00:01:00Z',
        timelineItems: [
          {
            __typename: 'BaseRefChangedEvent',
            createdAt: '2026-01-01T00:01:00Z',
            currentRefName: 'below',
            previousRefName: 'main',
          },
        ],
      },
    });
  }
);

it(
  'answers with the labels, the reviewers asked for and the mergeability the pull request has',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const { number } = openPullRequest(tester);
      tester.setLabel('bug', { color: 'd73a4a', description: 'Broken', isDefault: true });
      tester.updatePullRequest(number, {
        body: 'Moves the Factory onto the SDK.',
        labels: ['bug'],
        isDraft: true,
        mergeable: 'UNKNOWN',
        mergeStateStatus: 'UNKNOWN',
        canBeRebased: true,
        activeLockReason: 'TOO_HEATED',
        totalCommentsCount: 3,
      });
      tester.requestReview(number, 'hubot');
      return tester.github.changePullRequestBase(number, 'below');
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        active_lock_reason: 'too heated',
        body: 'Moves the Factory onto the SDK.',
        comments: 3,
        draft: true,
        labels: [
          {
            archived_at: null,
            color: 'd73a4a',
            default: true,
            description: 'Broken',
            id: expect.any(Number),
            name: 'bug',
            node_id: 'LA_bug',
            url: `${repository}/labels/bug`,
          },
        ],
        mergeable: null,
        mergeable_state: 'unknown',
        rebaseable: null,
        requested_reviewers: [restUser('hubot', expect.any(Number))],
      },
    });
  }
);

it(
  'answers a conflicting pull request as one that cannot be merged',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const { number } = openPullRequest(tester);
      tester.updatePullRequest(number, {
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        canBeRebased: false,
      });
      return tester.github.changePullRequestBase(number, 'below');
    });

    expect(result).toMatchObject({
      ok: true,
      value: { mergeable: false, mergeable_state: 'dirty', rebaseable: false },
    });
  }
);

it(
  'leaves a pull request that already has the base as it is',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const { number } = openPullRequest(tester);
      tester.advanceTime(60_000);
      const result = await tester.github.changePullRequestBase(number, 'main');
      return { result, read: await tester.github.readPullRequest(number) };
    });

    expect(observed.result).toMatchObject({
      ok: true,
      value: { base: { ref: 'main', sha: mainTip }, updated_at: '2026-01-01T00:00:00Z' },
    });
    expect(observed.read).toMatchObject({
      ok: true,
      value: { baseRefName: 'main', timelineItems: [], updatedAt: '2026-01-01T00:00:00Z' },
    });
  }
);

it.each<[string, (tester: GitHubTester, number: number) => string, GitHubFailure]>([
  [
    'a base branch the repository does not have',
    () => 'gone',
    invalidBase("Proposed base branch 'gone' was not found"),
  ],
  [
    'a closed pull request',
    (tester, number) => {
      tester.closePullRequest(number);
      return 'below';
    },
    invalidBase('Cannot change the base branch of a closed pull request.'),
  ],
  [
    'a merged pull request',
    (tester, number) => {
      tester.mergePullRequest(number);
      return 'below';
    },
    invalidBase('Cannot change the base branch of a closed pull request.'),
  ],
  [
    'the head branch as the base',
    () => 'use-the-sdk',
    invalidBase(
      "There are no new commits between base branch 'use-the-sdk' and head branch 'use-the-sdk'"
    ),
  ],
  [
    'a base that already holds every commit of the head',
    (tester) => {
      tester.forceMoveBranch('ahead', headTip);
      tester.pushCommit('ahead');
      return 'ahead';
    },
    invalidBase(
      "There are no new commits between base branch 'ahead' and head branch 'use-the-sdk'"
    ),
  ],
])(
  'rejects %s with the errors GitHub lists, and changes nothing',
  drivenAdapterIntegrationTests,
  async (_case, arrange, failure) => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const { number } = openPullRequest(tester);
      const base = arrange(tester, number);
      const result = await tester.github.changePullRequestBase(number, base);
      const read = await tester.github.readPullRequest(number);
      return {
        result,
        base: read.ok && read.value.baseRefName,
        events: read.ok && read.value.timelineItems,
      };
    });

    expect(observed).toEqual({
      result: { ok: false, failure, ...coreFacts },
      base: 'main',
      events: [],
    });
  }
);

it.each([
  ['a pull request the repository does not have', 999],
  ['an issue', 1],
])(
  'reports a change of the base of %s as not found',
  drivenAdapterIntegrationTests,
  async (_case, number) => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.createIssue();
      tester.createPullRequest({ headRefName: 'use-the-sdk' });
      return tester.github.changePullRequestBase(number, 'main');
    });

    expect(result).toEqual({
      ok: false,
      failure: { kind: 'not-found', status: 404, message: 'Not Found' },
      ...coreFacts,
    });
  }
);

it.each([
  [
    'a pull request number that is not positive',
    0,
    'main',
    'A pull request number is a positive integer, not 0.',
  ],
  ['an empty base', 1, '', 'A base is not empty.'],
  ['neither a number nor a base', 0, '', 'A pull request number is a positive integer, not 0.'],
])(
  'refuses %s before any request is made',
  drivenAdapterIntegrationTests,
  async (_case, number, base, message) => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejection: await tester.github.changePullRequestBase(number, base).catch(describeRejection),
      requests: tester.requests(),
    }));

    expect(observed).toEqual({ rejection: `RangeError: ${message}`, requests: [] });
  }
);

it(
  'records a change of base once, whether GitHub applied or rejected it',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      const { number } = openPullRequest(tester);
      await tester.github.changePullRequestBase(number, 'below');
      await tester.github.changePullRequestBase(number, 'gone');
      return tester.requests();
    });

    const write = {
      operation: 'changePullRequestBase',
      api: 'rest',
      resource: 'core',
      cost: 1,
      at: '2026-01-01T00:00:00.000Z',
      failure: null,
    };
    expect(requests).toEqual([write, write]);
  }
);

it(
  'sends the new base to the pull request, and answers as GitHub’s REST API does',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(
      async (tester) => {
        const { number } = openPullRequest(tester);
        await tester.github.changePullRequestBase(number, 'below');
        const [sent] = tester.http?.requests() ?? [];
        const answer = await fetch(`${tester.http?.baseUrl}/repos/octocat/demo/pulls/${number}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${tester.http?.token}` },
          body: JSON.stringify({ base: 'gone' }),
        });
        return {
          sent: { method: sent.method, path: sent.path, body: JSON.parse(sent.body) },
          status: answer.status,
          body: await answer.json(),
        };
      },
      { drivers: [httpDriver()] }
    );

    expect(observed).toEqual({
      sent: { method: 'PATCH', path: '/repos/octocat/demo/pulls/1', body: { base: 'below' } },
      status: 422,
      body: {
        message: 'Validation Failed',
        errors: [
          {
            resource: 'PullRequest',
            field: 'base',
            code: 'invalid',
            message: "Proposed base branch 'gone' was not found",
          },
        ],
        documentation_url: 'https://docs.github.com/rest/pulls/pulls#update-a-pull-request',
        status: '422',
      },
    });
  }
);

it(
  'answers a change of base in another repository with a 404',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(
      async (tester) => {
        const { number } = openPullRequest(tester);
        const answer = await fetch(`${tester.http?.baseUrl}/repos/octocat/other/pulls/${number}`, {
          method: 'PATCH',
          headers: { authorization: `Bearer ${tester.http?.token}` },
          body: JSON.stringify({ base: 'below' }),
        });
        return { status: answer.status, body: await answer.json() };
      },
      { drivers: [httpDriver()] }
    );

    expect(observed).toEqual({
      status: 404,
      body: {
        message: 'Not Found',
        documentation_url: 'https://docs.github.com/rest/pulls/pulls#update-a-pull-request',
        status: '404',
      },
    });
  }
);

it(
  'refuses an update of a pull request that changes anything but its base',
  drivenAdapterIntegrationTests,
  async () => {
    const tester = await startGitHubTester({ driver: httpDriver() });
    const { number } = openPullRequest(tester);

    const answer = await fetch(`${tester.http?.baseUrl}/repos/octocat/demo/pulls/${number}`, {
      method: 'PATCH',
      headers: { authorization: `Bearer ${tester.http?.token}` },
      body: JSON.stringify({ title: 'Renamed' }),
    });

    expect(answer.status).toBe(501);
    await expect(tester.stop()).rejects.toThrow(
      'The GitHub tester does not support an update of a pull request that changes anything but its base.'
    );
  }
);
