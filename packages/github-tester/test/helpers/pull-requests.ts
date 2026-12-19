import type { GitHubTester } from '../../src/index.js';
import { headTip } from '../fixtures/new-pull-request.js';

export const graphqlFacts = (used: number) => ({
  quota: {
    resource: 'graphql',
    limit: 5000,
    remaining: 5000 - used,
    used,
    resetAt: '2026-01-01T01:00:00.000Z',
    retryAfterSeconds: null,
    graphqlCost: 1,
  },
  scopes: ['repo', 'project'],
});

export const pushedTip = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const rewrittenTip = 'cccccccccccccccccccccccccccccccccccccccc';

export const hubot = {
  __typename: 'User',
  avatarUrl: 'https://avatars.githubusercontent.com/hubot',
  id: 'U_hubot',
  login: 'hubot',
  resourcePath: '/hubot',
  url: 'https://github.com/hubot',
};

export const openPullRequest = (tester: GitHubTester, headRefName = 'use-the-sdk') =>
  tester.createPullRequest({ headRefName, headRefOid: headTip, title: 'Use the SDK' });
