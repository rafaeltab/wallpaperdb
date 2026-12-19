import type { GitHubTester } from '../../src/index.js';

export const coreFacts = {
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

export const layers = ['layer-1', 'layer-2', 'layer-3'];

/**
 * Opens pull requests #1 to #3, the first on `main` and each other one on the branch of the one
 * before, and pull request #4 on `main` beside them. Returns the head commit of each layer.
 */
export function openChain(tester: GitHubTester): readonly string[] {
  const tips = layers.map((layer) => tester.pushCommit(layer));
  layers.forEach((layer, index) => {
    tester.createPullRequest({
      headRefName: layer,
      baseRefName: layers[index - 1] ?? 'main',
      title: `Layer ${index + 1}`,
    });
  });
  tester.createPullRequest({ headRefName: 'aside', title: 'Aside' });
  return tips;
}
