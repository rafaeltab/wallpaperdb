import { expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

it(
  'indexes the items of the Project page by page with the default branch',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      const tip = tester.pushCommit('main');
      const issue = tester.createIssue();
      const pullRequest = tester.createPullRequest({ headRefName: 'index' });
      const archived = tester.createIssue();
      const items = [issue, pullRequest, archived].map(tester.addProjectItem);
      tester.archiveProjectItem(archived);
      const index = await tester.github.readProjectIndex({ pageSize: 1 });
      return { tip, items, index, costs: tester.requests().map(({ cost }) => cost) };
    });

    const updatedAt = '2026-01-01T00:00:00Z';
    expect(observed.index).toMatchObject({
      ok: true,
      value: {
        defaultBranch: { name: 'main', oid: observed.tip },
        items: [
          {
            id: observed.items[0],
            isArchived: false,
            updatedAt,
            content: {
              __typename: 'Issue',
              number: 1,
              state: 'OPEN',
              updatedAt,
              url: 'https://github.com/octocat/demo/issues/1',
            },
          },
          {
            id: observed.items[1],
            content: {
              __typename: 'PullRequest',
              number: 2,
              state: 'OPEN',
              updatedAt,
              url: 'https://github.com/octocat/demo/pull/2',
            },
          },
        ],
        totalCount: 2,
      },
      quota: { graphqlCost: 2 },
    });
    expect(observed.costs).toEqual([1, 1]);
  }
);

it(
  'indexes only the content it is told to read and the items that match',
  drivenAdapterIntegrationTests,
  async () => {
    const observed = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue());
      tester.addProjectItem(tester.createPullRequest({ headRefName: 'index' }));
      const { github } = tester;
      return {
        contents: await github.readProjectIndex({ contents: ['PullRequest'] }),
        matching: await github.readProjectIndex({ query: 'is:issue', contents: ['Issue'] }),
      };
    });

    expect(observed.contents).toMatchObject({
      ok: true,
      value: {
        items: [{ content: { __typename: 'Issue' } }, { content: { number: 2, state: 'OPEN' } }],
      },
    });
    expect(observed.matching).toMatchObject({
      ok: true,
      value: { items: [{ content: { number: 1 } }], totalCount: 1 },
    });
  }
);

it(
  'can claim a further page of the index that has no cursor',
  drivenAdapterIntegrationTests,
  async () => {
    const result = await runThroughEveryDriver(async (tester) => {
      tester.addProjectItem(tester.createIssue());
      tester.failNextRequest(
        { kind: 'page-claims-more-results' },
        { operation: 'readProjectIndex' }
      );
      return tester.github.readProjectIndex();
    });

    expect(result).toMatchObject({
      ok: false,
      failure: {
        kind: 'incomplete-read',
        message:
          'repositoryOwner.projectV2.items: GitHub announced a further page without its cursor',
      },
    });
  }
);
