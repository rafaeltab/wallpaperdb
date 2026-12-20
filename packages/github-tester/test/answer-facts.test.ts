import type { CallOptions, ResponseFacts } from '@wallpaperdb/github-sdk';
import { describe, expect, it } from 'vitest';
import { type GitHubTester, runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const answersOf = (
  call: (tester: GitHubTester, options: CallOptions) => Promise<unknown>,
  timeoutMs?: number
) =>
  runThroughEveryDriver(async (tester) => {
    const answers: ResponseFacts[] = [];
    await call(tester, { timeoutMs, onAnswer: (facts) => answers.push(facts) });
    return answers.map(({ quota: { resource, used, graphqlCost, retryAfterSeconds } }) => ({
      resource,
      used,
      graphqlCost,
      retryAfterSeconds,
    }));
  });

const graphqlPage = (used: number) => ({
  resource: 'graphql',
  used,
  graphqlCost: 1,
  retryAfterSeconds: null,
});

describe('answer facts', drivenAdapterIntegrationTests, () => {
  it('reports each page of a list to the caller', async () => {
    const answers = await answersOf((tester, options) => {
      for (let number = 0; number < 3; number += 1) tester.addProjectItem(tester.createIssue());
      return tester.github.readProjectIndex({ ...options, pageSize: 1 });
    });

    expect(answers).toEqual([1, 2, 3].map(graphqlPage));
  });

  it('reports a refused page after the pages before it', async () => {
    const answers = await answersOf(async (tester, options) => {
      const blocked = tester.createIssue();
      for (let number = 0; number < 3; number += 1) {
        tester.addBlockedBy(blocked, tester.createIssue());
      }
      await tester.github.readIssueBlockedBy(blocked, { ...options, pageSize: 2 });
      tester.failNextRequest({ kind: 'secondary-rate-limit', retryAfterSeconds: 7 });
      await tester.github.readIssueBlockedBy(blocked, { ...options, pageSize: 2 });
    });

    const core = { resource: 'core', graphqlCost: null, retryAfterSeconds: null };
    expect(answers).toEqual([
      { ...core, used: 1 },
      { ...core, used: 2 },
      { ...core, used: 2, retryAfterSeconds: 7 },
    ]);
  });

  it.each(['unavailable', 'timing-out'] as const)(
    'reports no answer of a GitHub that is %s',
    async (kind) => {
      const answers = await answersOf((tester, options) => {
        tester.failNextRequest({ kind });
        return tester.github.readRepository(options);
      }, 50);

      expect(answers).toEqual([]);
    }
  );
});
