import { expect, it } from 'vitest';
import { graphqlHeaders } from './fixtures/repository-response.js';
import { json, withGitHubStub } from './helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const oid = 'a'.repeat(40);
const updatedAt = '2026-01-01T00:00:00Z';
const item = (number: number, content: unknown) => ({
  content,
  id: `PVTI_${number}`,
  isArchived: false,
  updatedAt,
});
const issueUrl = 'https://github.com/octo-org/demo/issues/1';
const pullUrl = 'https://github.com/octo-org/demo/pull/2';
const answeredIssue = {
  __typename: 'Issue',
  issueState: 'OPEN',
  number: 1,
  updatedAt,
  url: issueUrl,
};
const answeredPullRequest = {
  __typename: 'PullRequest',
  number: 2,
  pullRequestState: 'MERGED',
  updatedAt,
  url: pullUrl,
};

interface PageAnswer {
  readonly nodes: readonly unknown[];
  readonly endCursor?: string;
  readonly branch?: string | null;
  readonly projectId?: string;
}

function page({ nodes, endCursor, branch = 'main', projectId = 'PVT_1' }: PageAnswer) {
  return json(
    {
      data: {
        repository: {
          defaultBranchRef: branch === null ? null : { name: branch, target: { oid } },
        },
        repositoryOwner: {
          projectV2: {
            id: projectId,
            items: {
              totalCount: 9,
              nodes,
              pageInfo: { hasNextPage: endCursor !== undefined, endCursor: endCursor ?? null },
            },
          },
        },
        rateLimit: { cost: 1 },
      },
    },
    graphqlHeaders
  );
}

/** Answers the pages in order, whatever each request asks for. */
const inOrder = (pages: readonly PageAnswer[]) => {
  const left = [...pages];
  return () => page(left.shift() ?? { nodes: [] });
};

it(
  'reads what each page of items holds together with the default branch of the first page',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [
      { nodes: [item(1, answeredIssue), item(2, answeredPullRequest)], endCursor: 'next' },
      { nodes: [item(3, { __typename: 'DraftIssue' }), item(4, null)], branch: 'later' },
    ];
    await withGitHubStub(inOrder(pages), async ({ github, requests }) => {
      const result = await github.readProjectIndex({ query: 'updated:>=2026-01-01', pageSize: 2 });

      expect(result).toMatchObject({
        ok: true,
        value: {
          projectId: 'PVT_1',
          defaultBranch: { name: 'main', oid },
          items: [
            item(1, { __typename: 'Issue', number: 1, state: 'OPEN', updatedAt, url: issueUrl }),
            item(2, {
              __typename: 'PullRequest',
              number: 2,
              state: 'MERGED',
              updatedAt,
              url: pullUrl,
            }),
            item(3, { __typename: 'DraftIssue' }),
            item(4, null),
          ],
          totalCount: 9,
        },
        quota: { graphqlCost: 2 },
      });
      expect(requests.map(({ body }) => JSON.parse(body).variables)).toEqual(
        [null, 'next'].map((after) => ({
          owner: 'octo-org',
          name: 'demo',
          projectOwner: 'octo-org',
          projectNumber: 7,
          first: 2,
          after,
          query: 'updated:>=2026-01-01',
        }))
      );
    });
  }
);

it(
  'asks for and accepts only the content it is told to read',
  drivenAdapterIntegrationTests,
  async () => {
    const pages = [{ nodes: [item(1, answeredIssue), item(2, { __typename: 'PullRequest' })] }];
    await withGitHubStub(inOrder(pages), async ({ github, requests }) => {
      const result = await github.readProjectIndex({ contents: ['Issue'] });

      const { query } = JSON.parse(requests[0].body);
      expect(query).toContain('... on Issue {');
      expect(query).not.toContain('... on PullRequest {');
      expect(result).toMatchObject({
        ok: true,
        value: { items: [{ content: { number: 1 } }, { content: { __typename: 'PullRequest' } }] },
      });
    });
  }
);

it('reports a repository without commits', drivenAdapterIntegrationTests, async () => {
  await withGitHubStub(inOrder([{ nodes: [], branch: null }]), async ({ github }) => {
    const result = await github.readProjectIndex();

    expect(result).toMatchObject({ ok: true, value: { defaultBranch: null, items: [] } });
  });
});

it('stops at its limit', drivenAdapterIntegrationTests, async () => {
  const pages = [
    { nodes: [item(1, answeredIssue), item(2, answeredPullRequest)], endCursor: 'next' },
    { nodes: [item(3, null)], endCursor: 'further' },
  ];
  await withGitHubStub(inOrder(pages), async ({ github, requests }) => {
    const result = await github.readProjectIndex({ limit: 3, pageSize: 2 });

    expect(result.ok && result.value.items.map(({ id }) => id)).toEqual([
      'PVTI_1',
      'PVTI_2',
      'PVTI_3',
    ]);
    expect(requests.map(({ body }) => JSON.parse(body).variables.first)).toEqual([2, 1]);
  });
});

it.each<[string, readonly PageAnswer[], string]>([
  [
    'pages belong to different Projects',
    [
      { nodes: [item(1, null)], endCursor: 'next' },
      { nodes: [], projectId: 'PVT_2' },
    ],
    'The pages GitHub answered belong to different Projects',
  ],
  [
    'a further page has no cursor',
    [{ nodes: [item(1, null)], endCursor: null as unknown as string }],
    'repositoryOwner.projectV2.items: GitHub announced a further page without its cursor',
  ],
])('fails as incomplete when %s', drivenAdapterIntegrationTests, async (_, pages, message) => {
  await withGitHubStub(inOrder(pages), async ({ github }) => {
    const result = await github.readProjectIndex();

    expect(result).toMatchObject({ ok: false, failure: { kind: 'incomplete-read', message } });
  });
});
