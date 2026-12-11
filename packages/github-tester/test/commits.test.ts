import type { CommitComparison, GitHubResult } from '@wallpaperdb/github-sdk';
import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { commit, mainTip, octocat } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const api = 'https://api.github.com';
const repository = `${api}/repos/octocat/demo`;
const web = 'https://github.com/octocat/demo';
const rewrittenTip = 'cccccccccccccccccccccccccccccccccccccccc';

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

const graphqlFacts = {
  ...coreFacts,
  quota: { ...coreFacts.quota, resource: 'graphql', graphqlCost: 1 },
};

const describeRejection = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message}` : String(error);

/** What a test needs to tell comparisons apart. */
function summary(result: GitHubResult<CommitComparison>) {
  if (!result.ok) return result.failure;
  const { status, ahead_by, behind_by, merge_base_commit, commits, files } = result.value;
  return {
    status,
    ahead_by,
    behind_by,
    mergeBase: merge_base_commit.sha,
    commits: commits.map(({ sha }) => sha),
    files: files.map(({ filename }) => filename),
  };
}

const octocatRest = {
  avatar_url: 'https://avatars.githubusercontent.com/octocat',
  events_url: `${api}/users/octocat/events{/privacy}`,
  followers_url: `${api}/users/octocat/followers`,
  following_url: `${api}/users/octocat/following{/other_user}`,
  gists_url: `${api}/users/octocat/gists{/gist_id}`,
  gravatar_id: '',
  html_url: 'https://github.com/octocat',
  node_id: 'U_octocat',
  organizations_url: `${api}/users/octocat/orgs`,
  received_events_url: `${api}/users/octocat/received_events`,
  repos_url: `${api}/users/octocat/repos`,
  site_admin: false,
  starred_url: `${api}/users/octocat/starred{/owner}{/repo}`,
  subscriptions_url: `${api}/users/octocat/subscriptions`,
  type: 'User',
  url: `${api}/users/octocat`,
  user_view_type: 'public',
};

it(
  'compares a pushed commit with its base with every field of the comparison through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.advanceTime(60_000);
      const pushed = tester.pushCommit('feature/sdk', {
        message: 'Add the SDK\n\nWith a body.',
        files: ['sdk.md', 'docs/sdk.md'],
      });
      return { pushed, result: await tester.github.compareCommits('main', 'feature/sdk') };
    });

    const { pushed } = observed;
    const tree = observed.result.ok && observed.result.value.commits[0].commit.tree.sha;
    expect(observed.result).toEqual({
      ok: true,
      value: {
        ahead_by: 1,
        base_commit: expect.objectContaining({ sha: mainTip, parents: [] }),
        behind_by: 0,
        commits: [
          {
            author: { ...octocatRest, id: expect.any(Number), login: 'octocat' },
            comments_url: `${repository}/commits/${pushed}/comments`,
            commit: {
              author: {
                name: 'octocat',
                email: 'octocat@users.noreply.github.com',
                date: '2026-01-01T00:01:00Z',
              },
              comment_count: 0,
              committer: {
                name: 'octocat',
                email: 'octocat@users.noreply.github.com',
                date: '2026-01-01T00:01:00Z',
              },
              message: 'Add the SDK\n\nWith a body.',
              tree: { sha: tree, url: `${repository}/git/trees/${tree}` },
              url: `${repository}/git/commits/${pushed}`,
              verification: {
                payload: null,
                reason: 'unsigned',
                signature: null,
                verified: false,
                verified_at: null,
              },
            },
            committer: { ...octocatRest, id: expect.any(Number), login: 'octocat' },
            html_url: `${web}/commit/${pushed}`,
            node_id: `C_${pushed}`,
            parents: [
              {
                html_url: `${web}/commit/${mainTip}`,
                sha: mainTip,
                url: `${repository}/commits/${mainTip}`,
              },
            ],
            sha: pushed,
            url: `${repository}/commits/${pushed}`,
          },
        ],
        diff_url: `${web}/compare/main...feature/sdk.diff`,
        files: [
          expect.objectContaining({
            filename: 'sdk.md',
            status: 'added',
            additions: 1,
            deletions: 0,
            changes: 1,
            blob_url: `${web}/blob/${pushed}/sdk.md`,
          }),
          expect.objectContaining({
            filename: 'docs/sdk.md',
            raw_url: `${web}/raw/${pushed}/docs%2Fsdk.md`,
          }),
        ],
        html_url: `${web}/compare/main...feature/sdk`,
        merge_base_commit: expect.objectContaining({ sha: mainTip }),
        patch_url: `${web}/compare/main...feature/sdk.patch`,
        permalink_url: `${web}/compare/octocat:0000000...octocat:${pushed.slice(0, 7)}`,
        status: 'ahead',
        total_commits: 1,
        url: `${repository}/compare/main...feature/sdk`,
      },
      ...coreFacts,
    });
  }
);

it(
  'reports commits GitHub made itself as committed and signed by GitHub',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.pushCommit('feature');
      return tester.github.compareCommits('feature', 'main');
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        merge_base_commit: {
          sha: mainTip,
          commit: {
            message: 'Initial commit',
            committer: { name: 'GitHub', email: 'noreply@github.com' },
            verification: {
              verified: true,
              reason: 'valid',
              signature: expect.stringMatching(/^-----BEGIN PGP SIGNATURE-----/),
              payload: expect.stringMatching(/^tree [0-9a-f]{40}\nauthor octocat /),
              verified_at: '2026-01-01T00:00:00Z',
            },
          },
          committer: { login: 'web-flow' },
        },
      },
    });
  }
);

it(
  'reports identical, ahead, behind and diverged histories with their merge base through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const shared = tester.pushCommit('main', { files: ['shared.md'] });
      tester.forceMoveBranch('topic', shared);
      const identical = summary(await tester.github.compareCommits('main', 'topic'));
      const topic = tester.pushCommit('topic', { files: ['topic.md'] });
      const ahead = summary(await tester.github.compareCommits('main', 'topic'));
      const behind = summary(await tester.github.compareCommits('topic', 'main'));
      const fix = tester.pushCommit('main', { files: ['fix.md'] });
      const diverged = summary(await tester.github.compareCommits('main', 'topic'));
      return { shared, topic, fix, identical, ahead, behind, diverged };
    });

    const { shared, topic } = observed;
    expect(observed).toMatchObject({
      identical: {
        status: 'identical',
        ahead_by: 0,
        behind_by: 0,
        mergeBase: shared,
        commits: [],
        files: [],
      },
      ahead: {
        status: 'ahead',
        ahead_by: 1,
        behind_by: 0,
        mergeBase: shared,
        commits: [topic],
        files: ['topic.md'],
      },
      behind: { status: 'behind', ahead_by: 0, behind_by: 1, mergeBase: shared, commits: [] },
      diverged: {
        status: 'diverged',
        ahead_by: 1,
        behind_by: 1,
        mergeBase: shared,
        commits: [topic],
        files: ['topic.md'],
      },
    });
  }
);

it(
  'compares commits named by their ids, and a merged branch as behind its base',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const first = tester.pushCommit('feature', { files: ['first.md'] });
      const second = tester.pushCommit('feature', { files: ['second.md'] });
      const byId = summary(await tester.github.compareCommits(mainTip, second));
      const merged = tester.createPullRequest({ headRefName: 'feature' });
      tester.mergePullRequest(merged);
      const afterMerge = summary(await tester.github.compareCommits('main', 'feature'));
      return { first, second, byId, afterMerge };
    });

    expect(observed).toMatchObject({
      byId: {
        status: 'ahead',
        ahead_by: 2,
        mergeBase: mainTip,
        commits: [observed.first, observed.second],
        files: ['first.md', 'second.md'],
      },
      afterMerge: {
        status: 'behind',
        ahead_by: 0,
        behind_by: 1,
        mergeBase: observed.second,
        commits: [],
      },
    });
  }
);

it(
  'reports a comparison with a branch or commit the repository does not have as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const results = await runThroughEveryDriver(async (tester) => [
      await tester.github.compareCommits('main', 'gone'),
      await tester.github.compareCommits('9'.repeat(40), 'main'),
    ]);

    const notFound = {
      ok: false,
      failure: { kind: 'not-found', status: 404, message: 'Not Found' },
    };
    expect(results).toEqual([
      { ...notFound, ...coreFacts },
      {
        ...notFound,
        ...coreFacts,
        quota: { ...coreFacts.quota, remaining: 4998, used: 2 },
      },
    ]);
  }
);

it(
  'fails a comparison as incomplete when GitHub would leave out commits or changed files',
  drivenAdapterIntegrationTests,
  async () => {
    const results = await runThroughEveryDriver(async (tester) => {
      for (let pushed = 0; pushed < 251; pushed += 1) tester.pushCommit('long', { files: [] });
      const files = (count: number) => Array.from({ length: count }, (_, index) => `${index}.md`);
      tester.pushCommit('wide', { files: files(300) });
      tester.pushCommit('almost-wide', { files: files(299) });
      return [
        summary(await tester.github.compareCommits('main', 'long')),
        summary(await tester.github.compareCommits('main', 'wide')),
        summary(await tester.github.compareCommits('main', 'almost-wide')),
      ];
    });

    expect(results).toMatchObject([
      { kind: 'incomplete-read', message: 'commits: GitHub holds more commits than it returned' },
      {
        kind: 'incomplete-read',
        message: 'files: GitHub may hold more changed files than it returned',
      },
      { status: 'ahead', ahead_by: 1 },
    ]);
  }
);

it(
  'reads a branch ref with every field of the commit it points at through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.setUser('octocat', { name: 'The Octocat' });
      tester.advanceTime(60_000);
      const pushed = tester.pushCommit('feature/sdk', {
        message: 'Add <the> SDK\n\nWith a body.',
        files: ['sdk.md', 'docs/sdk.md'],
      });
      return { pushed, result: await tester.github.readBranchRef('feature/sdk') };
    });

    const { pushed } = observed;
    const author = {
      avatarUrl: octocat.avatarUrl,
      date: '2026-01-01T00:01:00Z',
      email: 'octocat@users.noreply.github.com',
      name: 'The Octocat',
      user: { ...octocat, name: 'The Octocat' },
    };
    expect(observed.result).toEqual({
      ok: true,
      value: {
        id: 'REF_feature/sdk',
        name: 'feature/sdk',
        prefix: 'refs/heads/',
        target: {
          __typename: 'Commit',
          ...commit(pushed),
          additions: 2,
          author,
          authoredByCommitter: true,
          authoredDate: '2026-01-01T00:01:00Z',
          changedFilesIfAvailable: 2,
          committedDate: '2026-01-01T00:01:00Z',
          committedViaWeb: false,
          committer: author,
          deletions: 0,
          message: 'Add <the> SDK\n\nWith a body.',
          messageBody: 'With a body.',
          messageBodyHTML: 'With a body.',
          messageHeadline: 'Add <the> SDK',
          messageHeadlineHTML: 'Add &lt;the&gt; SDK',
          parents: [commit(mainTip)],
          resourcePath: `/octocat/demo/commit/${pushed}`,
          signature: null,
          treeResourcePath: `/octocat/demo/tree/${pushed}`,
          treeUrl: `${web}/tree/${pushed}`,
          url: `${web}/commit/${pushed}`,
          viewerCanSubscribe: true,
          viewerSubscription: 'UNSUBSCRIBED',
        },
      },
      ...graphqlFacts,
    });
  }
);

it(
  'reads the commit GitHub made for a merge with both parents and GitHub’s signature',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const head = tester.pushCommit('feature');
      tester.mergePullRequest(tester.createPullRequest({ headRefName: 'feature', title: 'Feat' }));
      return { head, result: await tester.github.readBranchRef('main') };
    });

    expect(observed.result).toMatchObject({
      ok: true,
      value: {
        target: {
          message: 'Merge pull request #1 from octocat/feature\n\nFeat',
          messageHeadline: 'Merge pull request #1 from octocat/feature',
          messageBody: 'Feat',
          parents: [commit(mainTip), commit(observed.head)],
          committedViaWeb: true,
          authoredByCommitter: false,
          committer: { name: 'GitHub', email: 'noreply@github.com', user: null },
          signature: {
            __typename: 'GpgSignature',
            isValid: true,
            state: 'VALID',
            wasSignedByGitHub: true,
            signer: { login: 'web-flow', name: 'GitHub Web Flow' },
          },
        },
      },
    });
  }
);

it(
  'reports a branch the repository does not have, or no longer has, as not found',
  drivenAdapterIntegrationTests,
  async () => {
    const results = await runThroughEveryDriver(async (tester) => {
      tester.pushCommit('doomed');
      tester.deleteBranch('doomed');
      return [
        await tester.github.readBranchRef('gone'),
        await tester.github.readBranchRef('doomed'),
      ];
    });

    expect(results.map((result) => !result.ok && result.failure)).toEqual([
      { kind: 'not-found', status: 200, message: 'The repository has no branch gone.' },
      { kind: 'not-found', status: 200, message: 'The repository has no branch doomed.' },
    ]);
  }
);

it(
  'shows commits pushed to the default branch as its tip',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const pushed = tester.pushCommit('main');
      const before = await tester.github.readRepository();
      tester.setDefaultBranch({ name: 'trunk', tip: pushed });
      const onTrunk = tester.pushCommit('trunk');
      const after = await tester.github.readRepository();
      const tip = (read: typeof before) => read.ok && read.value.defaultBranchRef?.target?.oid;
      return { pushed, onTrunk, tips: [tip(before), tip(after)] };
    });

    expect(observed.tips).toEqual([observed.pushed, observed.onTrunk]);
  }
);

it(
  'force-moves a branch, and records a force push on the pull requests based on it only when commits are left behind',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const base = tester.pushCommit('base');
      const based = tester.createPullRequest({ headRefName: 'topic', baseRefName: 'base' });
      tester.pushCommit('elsewhere');
      tester.forceMoveBranch('elsewhere', base);
      const ahead2 = tester.pushCommit('elsewhere');
      tester.forceMoveBranch('base', ahead2);
      const fastForward = await tester.github.readPullRequest(based);
      tester.forceMoveBranch('base', rewrittenTip);
      const rewritten = await tester.github.compareCommits('base', ahead2);
      const forced = await tester.github.readPullRequest(based);
      return { base, ahead2, fastForward, rewritten: summary(rewritten), forced };
    });

    expect(observed.fastForward).toMatchObject({
      ok: true,
      value: { baseRef: { target: { oid: observed.ahead2 } }, timelineItems: [] },
    });
    expect(observed.rewritten).toMatchObject({
      status: 'diverged',
      mergeBase: observed.base,
      commits: [observed.ahead2],
    });
    expect(observed.forced).toMatchObject({
      ok: true,
      value: {
        baseRefOid: rewrittenTip,
        timelineItems: [
          {
            __typename: 'BaseRefForcePushedEvent',
            beforeCommit: commit(observed.ahead2),
            afterCommit: commit(rewrittenTip),
          },
        ],
      },
    });
  }
);

it.each<[string, (tester: GitHubTester) => void, string]>([
  [
    'delete a branch the repository does not have',
    (tester) => tester.deleteBranch('gone'),
    'The simulated repository has no branch gone.',
  ],
  [
    'delete the default branch',
    (tester) => tester.deleteBranch('main'),
    'The default branch main cannot be deleted.',
  ],
])('refuses to %s', drivenAdapterIntegrationTests, async (_case, run, message) => {
  const observed = await runThroughEveryDriver(async (tester) => {
    try {
      run(tester);
      return 'accepted';
    } catch (error) {
      return describeRejection(error);
    }
  });

  expect(observed).toBe(`RangeError: ${message}`);
});

it(
  'records a comparison as one REST request and a branch ref read as one GraphQL request',
  drivenAdapterIntegrationTests,
  async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      await tester.github.compareCommits('main', 'main');
      await tester.github.readBranchRef('main');
      return tester.requests().map(({ operation, api, resource, cost }) => ({
        operation,
        api,
        resource,
        cost,
      }));
    });

    expect(requests).toEqual([
      { operation: 'compareCommits', api: 'rest', resource: 'core', cost: 1 },
      { operation: 'readBranchRef', api: 'graphql', resource: 'graphql', cost: 1 },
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
] as const)(
  'fails a comparison and a branch ref read when GitHub is scripted to be %s',
  drivenAdapterIntegrationTests,
  async (_state, failure, reported) => {
    const results = await runThroughEveryDriver(async (tester) => {
      tester.failNextRequest(failure, { times: 2 });
      return [
        await tester.github.compareCommits('main', 'main'),
        await tester.github.readBranchRef('main'),
      ];
    });

    expect(results).toMatchObject([
      { ok: false, failure: reported },
      { ok: false, failure: reported },
    ]);
  }
);

it(
  'refuses a comparison once the REST quota is exhausted',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.setQuota('core', { limit: 5000, remaining: 0 });
      return tester.github.compareCommits('main', 'main');
    });

    expect(result).toMatchObject({
      ok: false,
      failure: { kind: 'primary-quota-exhausted', status: 403 },
      quota: { resource: 'core', remaining: 0 },
    });
  }
);

it(
  'rejects an empty branch name or commit without a request, through both drivers',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => ({
      rejections: [
        await tester.github.compareCommits('', 'main').catch(describeRejection),
        await tester.github.compareCommits('main', '').catch(describeRejection),
        await tester.github.readBranchRef('').catch(describeRejection),
      ],
      requests: tester.requests().length,
    }));

    expect(observed).toEqual({
      rejections: [
        'RangeError: A base is not empty.',
        'RangeError: A head is not empty.',
        'RangeError: A branch name is not empty.',
      ],
      requests: 0,
    });
  }
);
