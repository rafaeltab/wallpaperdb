import { expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { commit, mainTip, octocat } from './fixtures/new-pull-request.js';
import { coreFacts, describeRejection, summary, web } from './helpers/commits.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const rewrittenTip = 'cccccccccccccccccccccccccccccccccccccccc';

const graphqlFacts = {
  ...coreFacts,
  quota: { ...coreFacts.quota, resource: 'graphql', graphqlCost: 1 },
};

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
