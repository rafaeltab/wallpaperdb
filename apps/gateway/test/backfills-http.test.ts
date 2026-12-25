import { Effect, Redacted } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type BackfillStatus,
  BackfillStoreUnavailable,
} from '../src/capabilities/backfill/index.js';
import { createTestHttpApp, httpConfig, noBackfills } from './helpers/http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'operator-token-of-more-than-thirty-two-characters';
const authorization = `Bearer ${token}`;
const config = { ...httpConfig, projectionVersion: 2, operatorToken: Redacted.make(token) };

async function respond(
  request: { method: 'GET' | 'POST'; url: string; headers?: Record<string, string> },
  backfills: Partial<typeof noBackfills> = {},
  configuration: Parameters<typeof createTestHttpApp>[0] = config
) {
  const app = await createTestHttpApp(configuration, {
    backfills: { ...noBackfills, ...backfills },
  });
  try {
    return await app.inject({ headers: { authorization }, ...request });
  } finally {
    await app.close();
  }
}

describe('Backfill operator HTTP contract', drivingAdapterUnitTests, () => {
  it('shows the catalogue and the progress of each source', async () => {
    const statuses: BackfillStatus[] = [
      {
        source: 'profiles',
        required: true,
        run: { state: 'running', startedAt: '2026-01-01T00:00:00.000Z', pages: 2, facts: 200 },
      },
      { source: 'extras', required: false },
    ];
    const response = await respond(
      { method: 'GET', url: '/internal/backfills' },
      {
        catalogue: () => Effect.succeed('backfilling'),
        status: () => Effect.succeed(statuses),
      }
    );
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({
      projectionVersion: 2,
      catalogue: 'backfilling',
      backfills: [
        {
          source: 'profiles',
          required: true,
          state: 'running',
          startedAt: '2026-01-01T00:00:00.000Z',
          pages: 2,
          facts: 200,
        },
        { source: 'extras', required: false, state: 'not-started' },
      ],
    });
  });

  it.each([
    ['Started', 202, { source: 'profiles', state: 'running' }],
    ['AlreadyRunning', 409, { title: 'Backfill already running' }],
    ['UnknownSource', 404, { title: 'Not found' }],
  ] as const)('answers a start that is %s with %i', async (_tag, status, body) => {
    const started: [string, string][] = [];
    const response = await respond(
      { method: 'POST', url: '/internal/backfills/profiles' },
      {
        start: ({ operator }, source) =>
          Effect.sync(() => {
            started.push([operator, source]);
            return { _tag };
          }),
      }
    );
    expect(started).toEqual([['operator', 'profiles']]);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject(body);
  });

  it.each([
    ['GET', '/internal/backfills'],
    ['POST', '/internal/backfills/profiles'],
  ] as const)('refuses %s %s without the operator token', async (method, url) => {
    const untouched = {
      catalogue: () => Effect.die('not authorized'),
      start: () => Effect.die('not authorized'),
      status: () => Effect.die('not authorized'),
    };
    const credentials: Record<string, string>[] = [
      {},
      { authorization: `Bearer ${'x'.repeat(40)}` },
    ];
    for (const headers of credentials) {
      const response = await respond({ method, url, headers }, untouched);
      expect(response.statusCode).toBe(401);
      expect(response.headers['content-type']).toContain('application/problem+json');
    }
    expect((await respond({ method, url }, untouched, httpConfig)).statusCode).toBe(401);
  });

  it.each([
    ['GET', '/internal/backfills'],
    ['POST', '/internal/backfills/profiles'],
  ] as const)('answers %s %s with 503 when the state is unavailable', async (method, url) => {
    const failure = Effect.fail(new BackfillStoreUnavailable({ cause: 'private cause' }));
    const response = await respond(
      { method, url },
      { start: () => failure, status: () => failure }
    );
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
  });
});
