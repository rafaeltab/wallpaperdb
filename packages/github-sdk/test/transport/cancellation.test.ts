import { describe, expect, it } from 'vitest';
import type { GitHub, QuotaFacts } from '../../src/index.js';
import { blockedByAnswer, blockingIssue, coreHeaders } from '../fixtures/blocked-by-response.js';
import { graphqlHeaders, repositoryResponse } from '../fixtures/repository-response.js';
import { json, withGitHubStub } from '../helpers/github-stub.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';

const noQuota: QuotaFacts = {
  resource: null,
  limit: null,
  remaining: null,
  used: null,
  resetAt: null,
  retryAfterSeconds: null,
  graphqlCost: null,
};
const operations = ['readRepository', 'readRateLimit'] as const satisfies readonly (keyof GitHub)[];

describe('cancellation', drivenAdapterIntegrationTests, () => {
  describe.each(operations)('%s', (operation) => {
    it('stops waiting when the caller aborts the call in flight', async () => {
      const caller = new AbortController();
      await withGitHubStub(
        () => {
          caller.abort();
          return 'hang';
        },
        async ({ github }) => {
          const result = await github[operation]({ signal: caller.signal, timeoutMs: 30_000 });

          expect(result).toEqual({
            ok: false,
            failure: { kind: 'cancelled' },
            quota: noQuota,
            scopes: null,
          });
        }
      );
    });

    it('sends nothing when the signal is already aborted', async () => {
      await withGitHubStub(
        () => 'hang',
        async ({ github, requests }) => {
          const result = await github[operation]({ signal: AbortSignal.abort() });

          expect(result).toMatchObject({ ok: false, failure: { kind: 'cancelled' } });
          expect(requests).toEqual([]);
        }
      );
    });

    it('gives up when GitHub does not answer within the timeout', async () => {
      await withGitHubStub(
        () => 'hang',
        async ({ github, requests }) => {
          const result = await github[operation]({
            signal: new AbortController().signal,
            timeoutMs: 50,
          });

          expect(result).toEqual({
            ok: false,
            failure: { kind: 'timeout' },
            quota: noQuota,
            scopes: null,
          });
          expect(requests).toHaveLength(1);
        }
      );
    });
  });

  it('answers normally when GitHub responds before the timeout', async () => {
    await withGitHubStub(
      () => json(repositoryResponse, graphqlHeaders),
      async ({ github }) => {
        const result = await github.readRepository({ timeoutMs: 30_000 });

        expect(result).toMatchObject({ ok: true, value: { nameWithOwner: 'octo-org/demo' } });
      }
    );
  });

  it('keeps the quota facts GitHub sent when the response body never completes', async () => {
    const headers = {
      'x-oauth-scopes': 'repo, project',
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '4962',
      'x-ratelimit-reset': '1767227400',
      'x-ratelimit-resource': 'graphql',
      'x-ratelimit-used': '38',
    };
    await withGitHubStub(
      () => ({ headers, body: '{"data":', stalled: true }),
      async ({ github }) => {
        const result = await github.readRepository({ timeoutMs: 50 });

        expect(result).toEqual({
          ok: false,
          failure: { kind: 'timeout' },
          quota: {
            resource: 'graphql',
            limit: 5000,
            remaining: 4962,
            used: 38,
            resetAt: '2026-01-01T00:30:00.000Z',
            retryAfterSeconds: null,
            graphqlCost: null,
          },
          scopes: ['repo', 'project'],
        });
      }
    );
  });

  it('gives up on a read of four pages that each answer within the timeout but together outlast it', async () => {
    const nextPage = (page: number) =>
      `<https://api.github.com/repositories/1/issues/42/dependencies/blocked_by?page=${page + 1}>; rel="next"`;
    await withGitHubStub(
      ({ path }) => {
        const page = Number(new URL(path, 'http://stub').searchParams.get('page'));
        return {
          ...json([blockedByAnswer(blockingIssue(page))], {
            ...coreHeaders,
            link: page < 4 ? nextPage(page) : '',
          }),
          delayMs: 300,
        };
      },
      async ({ github, requests }) => {
        const result = await github.readIssueBlockedBy(42, { timeoutMs: 750 });

        expect(result).toMatchObject({ ok: false, failure: { kind: 'timeout' } });
        expect(requests.length).toBeLessThan(4);
      }
    );
  });
});
