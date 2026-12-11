import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { octocat } from './fixtures/new-pull-request.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const pullRequestReference = (number: number, title: string, state = 'OPEN') => ({
  __typename: 'PullRequest',
  id: `PR_${number}`,
  number,
  state,
  title,
  url: `https://github.com/octocat/demo/pull/${number}`,
});

it(
  'shows on an issue the pull requests that close it and each pull request that refers to it',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue({ title: 'Use the SDK' });
      tester.advanceTime(60_000);
      tester.createPullRequest({
        headRefName: 'closing',
        title: 'Closes it',
        author: 'hubot',
        closingIssues: [issue],
      });
      tester.advanceTime(60_000);
      tester.createPullRequest({
        headRefName: 'mentioning',
        title: 'Mentions it',
        mentionedIssues: [issue],
      });
      tester.createPullRequest({ headRefName: 'unrelated' });
      return tester.github.readIssue(issue);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        closedByPullRequestsReferences: [pullRequestReference(2, 'Closes it')],
        timelineItems: [
          {
            __typename: 'CrossReferencedEvent',
            actor: {
              __typename: 'User',
              avatarUrl: 'https://avatars.githubusercontent.com/hubot',
              id: 'U_hubot',
              login: 'hubot',
              resourcePath: '/hubot',
              url: 'https://github.com/hubot',
            },
            createdAt: '2026-01-01T00:01:00Z',
            id: 'CRE_2_1',
            isCrossRepository: false,
            referencedAt: '2026-01-01T00:01:00Z',
            resourcePath: '/octocat/demo/issues/1#ref-pullrequest-1002',
            source: pullRequestReference(2, 'Closes it'),
            url: 'https://github.com/octocat/demo/issues/1#ref-pullrequest-1002',
            willCloseTarget: true,
          },
          {
            __typename: 'CrossReferencedEvent',
            actor: octocat,
            createdAt: '2026-01-01T00:02:00Z',
            id: 'CRE_3_1',
            isCrossRepository: false,
            referencedAt: '2026-01-01T00:02:00Z',
            resourcePath: '/octocat/demo/issues/1#ref-pullrequest-1003',
            source: pullRequestReference(3, 'Mentions it'),
            url: 'https://github.com/octocat/demo/issues/1#ref-pullrequest-1003',
            willCloseTarget: false,
          },
        ],
      },
    });
    expect(result.ok && result.value.timelineItems).toHaveLength(2);
  }
);

it(
  'shows an issue without pull requests as closed by none and referred to by none',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      tester.createPullRequest({ headRefName: 'unrelated' });
      return tester.github.readIssue(issue);
    });

    expect(result).toMatchObject({
      ok: true,
      value: { closedByPullRequestsReferences: [], timelineItems: [] },
    });
  }
);

it(
  'closes the issues a pull request closes when it is merged into the default branch',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const closed = tester.createIssue({ title: 'Closed by the merge' });
      const mentioned = tester.createIssue({ title: 'Only mentioned' });
      const number = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        title: 'Use the SDK',
        closingIssues: [closed],
        mentionedIssues: [mentioned],
      });
      tester.advanceTime(60_000);
      tester.mergePullRequest(number);
      return tester.github.readIssues([closed, mentioned]);
    });

    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          issue: {
            state: 'CLOSED',
            stateReason: 'COMPLETED',
            closedAt: '2026-01-01T00:01:00Z',
            closedByPullRequestsReferences: [pullRequestReference(3, 'Use the SDK', 'MERGED')],
            timelineItems: [
              { source: pullRequestReference(3, 'Use the SDK', 'MERGED'), willCloseTarget: false },
            ],
          },
        },
        {
          issue: {
            state: 'OPEN',
            closedByPullRequestsReferences: [],
            timelineItems: [{ source: { number: 3 }, willCloseTarget: false }],
          },
        },
      ],
    });
  }
);

it(
  'leaves an issue open when the pull request that closes it is merged into another branch or closed',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      const stacked = tester.createPullRequest({
        headRefName: 'above',
        baseRefName: 'below',
        closingIssues: [issue],
      });
      const abandoned = tester.createPullRequest({ headRefName: 'other', closingIssues: [issue] });
      tester.mergePullRequest(stacked);
      tester.closePullRequest(abandoned);
      return tester.github.readIssue(issue);
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        state: 'OPEN',
        closedByPullRequestsReferences: [
          { number: 2, state: 'MERGED' },
          { number: 3, state: 'CLOSED' },
        ],
        timelineItems: [{ willCloseTarget: false }, { willCloseTarget: false }],
      },
    });
  }
);

it(
  'no longer shows a link the DSL removed, and keeps the time of one it kept',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const kept = tester.createIssue();
      const dropped = tester.createIssue();
      const number = tester.createPullRequest({
        headRefName: 'use-the-sdk',
        closingIssues: [kept, dropped],
      });
      tester.advanceTime(60_000);
      tester.updatePullRequest(number, { closingIssues: [], mentionedIssues: [kept] });
      return tester.github.readIssues([kept, dropped]);
    });

    expect(result).toMatchObject({
      ok: true,
      value: [
        {
          issue: {
            closedByPullRequestsReferences: [],
            timelineItems: [{ createdAt: '2026-01-01T00:00:00Z', willCloseTarget: false }],
          },
        },
        { issue: { closedByPullRequestsReferences: [], timelineItems: [] } },
      ],
    });
  }
);

it(
  'lists issues with the pull requests that close them',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      tester.createPullRequest({ headRefName: 'use-the-sdk', closingIssues: [issue] });
      return tester.github.listIssues();
    });

    expect(result).toMatchObject({
      ok: true,
      value: {
        issues: [{ closedByPullRequestsReferences: [{ number: 2 }], timelineItems: [{}] }],
        totalCount: 1,
      },
    });
  }
);

it(
  'fails an issue read as a whole when more pull requests refer to the issue than GitHub serves at once',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      const issue = tester.createIssue();
      for (let index = 0; index < 101; index += 1) {
        tester.createPullRequest({ headRefName: `branch-${index}`, mentionedIssues: [issue] });
      }
      return tester.github.readIssue(issue);
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message: 'repository.issue.timelineItems: GitHub holds more entries than it returned',
      },
    });
  }
);
