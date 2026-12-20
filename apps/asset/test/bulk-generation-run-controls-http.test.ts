import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  BulkGeneration,
  BulkGenerationFailure,
  type ControlResult,
  type Run,
} from '../src/capabilities/bulk-generation/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

/** Internal facts the routes never show. */
const internals = { leaseId: 'lease-secret', exhausted: true };
const pausing: Run = Object.assign(
  {
    runId: 'run_1',
    planId: 'plan_1',
    revision: 'revision-a',
    scope: { kind: 'asset-ids', assetIds: ['asset_a'] },
    highWaterMark: 42,
    state: 'pausing',
    cursor: 7,
    progress: { assets: 10, dispatched: 6, skipped: 1, completed: 3, failed: 1 },
    createdAt: new Date('2026-12-01T11:00:00.000Z'),
  } satisfies Run,
  internals
);
const calls: unknown[] = [];
let app: FastifyInstance;

/** Each idempotency key names the outcome the capability returns. */
function control(operation: 'pause' | 'resume') {
  return (request: { readonly idempotencyKey: string; readonly runId: string }) =>
    Effect.suspend((): Effect.Effect<ControlResult, BulkGenerationFailure> => {
      calls.push({ operation, ...request });
      const key = request.idempotencyKey;
      if (key === 'outage')
        return Effect.fail(new BulkGenerationFailure({ operation, cause: 'x' }));
      if (key === 'changed' || key === 'unchanged' || key === 'replayed')
        return Effect.succeed({
          kind: key,
          run: { ...pausing, state: operation === 'pause' ? 'pausing' : 'running' },
        });
      return Effect.succeed({
        kind: 'rejected',
        reason:
          key === 'conflict'
            ? 'idempotency-conflict'
            : key === 'finished'
              ? 'run-finished'
              : key === 'replaced'
                ? 'needs-replan'
                : 'run-not-found',
      });
    });
}

beforeAll(async () => {
  app = await createHttpApp(
    { nodeEnv: 'test', port: 3003 },
    Layer.merge(
      Layer.succeed(Availability, {
        health: () => Effect.die('unused'),
        ready: () => Effect.die('unused'),
      }),
      Layer.succeed(AssetDelivery, {
        wallpaper: () => Effect.die('unused'),
        picture: () => Effect.die('unused'),
      })
    ),
    {
      bulkGenerationServices: Layer.succeed(BulkGeneration, {
        configuration: () => Effect.die('unused'),
        plan: () => Effect.die('unused'),
        inspect: () => Effect.die('unused'),
        advance: () => Effect.die('HTTP never plans'),
        start: () => Effect.die('unused'),
        run: () => Effect.die('unused'),
        execute: () => Effect.die('HTTP never executes'),
        pause: control('pause'),
        resume: control('resume'),
      }),
    }
  );
});
afterAll(async () => {
  await app?.close();
});
beforeEach(() => {
  calls.length = 0;
});
const problemType = (name: string) =>
  `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`;
const send = (operation: 'pause' | 'resume', runId: string, key?: string) =>
  app.inject({
    method: 'POST',
    url: `/bulk-generation/runs/${runId}/${operation}`,
    headers: key === undefined ? {} : { 'idempotency-key': key },
  });

describe('bulk generation run control routes', drivingAdapterUnitTests, () => {
  it.each(['pause', 'resume'] as const)('%ss the exact run and shows it', async (operation) => {
    for (const key of ['changed', 'unchanged', 'replayed']) {
      const response = await send(operation, 'run_1', key);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.json()).toEqual({
        runId: 'run_1',
        planId: 'plan_1',
        revision: 'revision-a',
        highWaterMark: 42,
        scope: { assetIds: ['asset_a'] },
        state: operation === 'pause' ? 'pausing' : 'running',
        createdAt: '2026-12-01T11:00:00.000Z',
      });
    }
    expect(calls).toEqual(
      ['changed', 'unchanged', 'replayed'].map((key) => ({
        operation,
        idempotencyKey: key,
        runId: 'run_1',
      }))
    );
  });

  it.each([
    ['conflict', 409, 'idempotency-conflict'],
    ['finished', 409, 'run-finished'],
    ['replaced', 409, 'needs-replan'],
    ['missing', 404, 'run-not-found'],
    ['outage', 503, 'processing-unavailable'],
  ])('answers a %s control with its problem', async (key, status, type) => {
    for (const operation of ['pause', 'resume'] as const) {
      const response = await send(operation, 'run_1', key);
      expect(response.statusCode).toBe(status);
      expect(response.headers['content-type']).toContain('application/problem+json');
      expect(response.json()).toMatchObject({ type: problemType(type), status });
    }
  });

  it.each([
    ['no idempotency key', 'run_1', undefined],
    ['an invalid idempotency key', 'run_1', 'key with spaces'],
    ['an invalid run ID', 'run.1', 'changed'],
  ])('rejects a control with %s before the capability', async (_name, runId, key) => {
    const response = await send('pause', runId, key);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: problemType('invalid-request') });
    expect(calls).toEqual([]);
  });
});
