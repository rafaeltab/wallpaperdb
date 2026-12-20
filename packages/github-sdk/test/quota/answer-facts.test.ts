import { describe, expect, it } from 'vitest';
import type { GitHub, ResponseFacts } from '../../src/index.js';
import { json, type StubbedReply, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

async function answersTo(
  replies: readonly StubbedReply[],
  call: (github: GitHub, onAnswer: (facts: ResponseFacts) => void) => Promise<unknown>
) {
  const left = [...replies];
  const answers: ResponseFacts[] = [];
  await withGitHubStub(
    () => left.shift() ?? 'drop',
    async ({ github }) => void (await call(github, (facts) => answers.push(facts)))
  );
  return answers.map(({ quota: { resource, used, graphqlCost } }) => ({
    resource,
    used,
    graphqlCost,
  }));
}

const quota = (resource: string, used: number) => ({
  'x-ratelimit-resource': resource,
  'x-ratelimit-used': String(used),
});

const blockedByPage = (used: number) => json([], quota('core', used));

describe('answer facts', drivenAdapterIntegrationTests, () => {
  it('reports the facts of each page a list is read in', async () => {
    const projectPage = (used: number, cost: number, endCursor: string | null) =>
      json(
        {
          data: {
            repository: { defaultBranchRef: null },
            repositoryOwner: {
              projectV2: {
                id: 'PVT_1',
                items: {
                  totalCount: 2,
                  nodes: [{ content: null, id: `${used}`, isArchived: false, updatedAt: 'now' }],
                  pageInfo: { hasNextPage: endCursor !== null, endCursor },
                },
              },
            },
            rateLimit: { cost },
          },
        },
        quota('graphql', used)
      );

    const answers = await answersTo(
      [projectPage(1, 1, 'next'), projectPage(3, 2, null)],
      (github, onAnswer) => github.readProjectIndex({ onAnswer })
    );

    expect(answers).toEqual([
      { resource: 'graphql', used: 1, graphqlCost: 1 },
      { resource: 'graphql', used: 3, graphqlCost: 2 },
    ]);
  });

  it('reports the facts of an answer that refuses', async () => {
    const refusal = json({ message: 'Forbidden' }, quota('core', 8), 403);

    const answers = await answersTo([refusal], (github, onAnswer) =>
      github.readCommitRelation('main', 'next', { onAnswer })
    );

    expect(answers).toEqual([{ resource: 'core', used: 8, graphqlCost: null }]);
  });

  it('reports nothing for a request without an answer', async () => {
    const answers = await answersTo(['drop'], (github, onAnswer) =>
      github.readIssueBlockedBy(1, { onAnswer })
    );

    expect(answers).toEqual([]);
  });

  it('reports a single page of a REST list once', async () => {
    const answers = await answersTo([blockedByPage(4)], (github, onAnswer) =>
      github.readIssueBlockedBy(1, { onAnswer })
    );

    expect(answers).toEqual([{ resource: 'core', used: 4, graphqlCost: null }]);
  });
});
