import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { mainTip } from './fixtures/new-pull-request.js';
import { coreFacts, describeRejection, summary, web } from './helpers/commits.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const api = 'https://api.github.com';
const repository = `${api}/repos/octocat/demo`;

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

it(
  'reports how two commits relate also when the comparison is too large to list',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const base = tester.pushCommit('main');
      tester.pushCommit('feature', {
        files: Array.from({ length: 301 }, (_, index) => `file-${index}.txt`),
      });
      const head = tester.pushCommit('feature');
      return {
        base,
        relation: await tester.github.readCommitRelation(base, head),
        reversed: await tester.github.readCommitRelation(head, base),
        missing: await tester.github.readCommitRelation(base, 'nowhere'),
        requests: tester.requests().map(({ operation, cost }) => [operation, cost]),
      };
    });

    const merge_base_commit = { sha: observed.base };
    expect(observed.relation).toMatchObject({
      ok: true,
      value: { ahead_by: 2, behind_by: 0, merge_base_commit, status: 'ahead' },
    });
    expect(observed.reversed).toMatchObject({
      ok: true,
      value: { ahead_by: 0, behind_by: 2, merge_base_commit, status: 'behind' },
    });
    expect(observed.missing).toMatchObject({ ok: false, failure: { kind: 'not-found' } });
    expect(observed.requests).toEqual(Array(3).fill(['readCommitRelation', 1]));
  }
);
