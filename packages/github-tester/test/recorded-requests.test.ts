import { describe, expect, it } from 'vitest';
import { runThroughEveryDriver } from '../src/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('recorded requests', drivenAdapterIntegrationTests, () => {
  it('records the requests it received with their quota cost', async () => {
    const requests = await runThroughEveryDriver(async (tester) => {
      await tester.github.readRepository();
      tester.advanceTime(5_000);
      await tester.github.readRateLimit();
      await tester.github.readRepository();
      return tester.requests();
    });

    expect(requests).toEqual([
      {
        operation: 'readRepository',
        api: 'graphql',
        resource: 'graphql',
        cost: 1,
        at: '2026-01-01T00:00:00.000Z',
        failure: null,
      },
      {
        operation: 'readRateLimit',
        api: 'rest',
        resource: 'core',
        cost: 0,
        at: '2026-01-01T00:00:05.000Z',
        failure: null,
      },
      {
        operation: 'readRepository',
        api: 'graphql',
        resource: 'graphql',
        cost: 1,
        at: '2026-01-01T00:00:05.000Z',
        failure: null,
      },
    ]);
  });

  it.each(['readRepository', 'readRateLimit'] as const)(
    'cancels %s before it reaches GitHub when the signal is already aborted',
    async (operation) => {
      const observed = await runThroughEveryDriver(async (tester) => ({
        result: await tester.github[operation]({ signal: AbortSignal.abort() }),
        requests: tester.requests(),
      }));

      expect(observed).toEqual({
        result: {
          ok: false,
          failure: { kind: 'cancelled' },
          quota: {
            resource: null,
            limit: null,
            remaining: null,
            used: null,
            resetAt: null,
            retryAfterSeconds: null,
            graphqlCost: null,
          },
          scopes: null,
        },
        requests: [],
      });
    }
  );

  it.each(['readRepository', 'readRateLimit'] as const)(
    'answers %s within the timeout and signal the caller passes',
    async (operation) => {
      const observed = await runThroughEveryDriver(async (tester) => {
        const result = await tester.github[operation]({
          signal: new AbortController().signal,
          timeoutMs: 30_000,
        });
        return { ok: result.ok, requests: tester.requests().map((request) => request.operation) };
      });

      expect(observed).toEqual({ ok: true, requests: [operation] });
    }
  );
});
