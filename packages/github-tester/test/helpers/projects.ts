import type { GitHubTester } from '../../src/index.js';

export const graphqlFacts = (used: number, graphqlCost = 1) => ({
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 5000 - used,
    used,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost,
  },
  scopes: ['repo', 'project'],
});

type ItemList = Awaited<ReturnType<GitHubTester['github']['listProjectItems']>>;

export const numbersOf = (result: ItemList) =>
  result.ok
    ? result.value.items.map(({ content }) => content && 'number' in content && content.number)
    : result.failure;
