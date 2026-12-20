import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BulkGeneration,
  BulkGenerationFailure,
  type InspectOutcome,
  type Plan,
  type PlanOutcome,
  type Run,
  type RunOutcome,
  type StartResult,
  type SummaryKey,
  type TargetSummary,
} from '../src/capabilities/bulk-generation/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { createHttpApp } from '../src/http/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const internals = { leaseId: 'lease-secret', cursor: 41, storageKey: 'assets/secret/key' };
const plan: Plan = Object.assign(
  {
    planId: 'plan_1',
    revision: 'revision-a',
    scope: { kind: 'asset-types', assetTypes: ['wallpaper'] },
    highWaterMark: 42,
    state: 'planned',
    assets: 3,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    plannedAt: new Date('2026-12-01T10:00:05.000Z'),
  } satisfies Plan,
  internals
);
/** Internal run facts; the run's own cursor is public. */
const runInternals = { leaseId: 'lease-secret', storageKey: 'assets/secret/key' };
const startedRun: Run = Object.assign(
  {
    runId: 'run_1',
    planId: 'plan_1',
    revision: 'revision-a',
    scope: { kind: 'asset-types', assetTypes: ['wallpaper'] },
    highWaterMark: 42,
    state: 'running',
    cursor: 7,
    progress: { assets: 10, dispatched: 6, skipped: 1, completed: 3, failed: 1 },
    createdAt: new Date('2026-12-01T11:00:00.000Z'),
  } satisfies Run,
  runInternals
);
const target = (name: string): TargetSummary => ({
  assetType: 'wallpaper',
  target: name,
  configured: true,
  applicable: 3,
  new: 2,
  unchanged: 1,
  retired: 0,
});
const calls: unknown[] = [];
let activated:
  | { revision: string; assetTypes: { assetType: string; targets: number }[] }
  | undefined;
let app: FastifyInstance;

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
        configuration: () => Effect.sync(() => activated),
        advance: () => Effect.die('HTTP never plans'),
        execute: () => Effect.die('HTTP never executes'),
        pause: () => Effect.die('Controls are covered separately'),
        resume: () => Effect.die('Controls are covered separately'),
        start: (request) =>
          Effect.suspend((): Effect.Effect<StartResult, BulkGenerationFailure> => {
            calls.push(request);
            const rejected = (reason: Extract<StartResult, { kind: 'rejected' }>['reason']) =>
              Effect.succeed({ kind: 'rejected' as const, reason });
            switch (request.idempotencyKey) {
              case 'outage':
                return Effect.fail(new BulkGenerationFailure({ operation: 'start', cause: 'x' }));
              case 'again':
                return Effect.succeed({ kind: 'already-started' as const, run: startedRun });
              case 'overlap':
                return Effect.succeed({ kind: 'overlapping-run' as const, runId: 'run_other' });
              case 'conflict':
                return rejected('idempotency-conflict');
              case 'changed':
                return rejected('configuration-changed');
              case 'planning':
                return rejected('plan-not-ready');
              case 'missing':
                return rejected('plan-not-found');
              default:
                return Effect.succeed({ kind: 'started' as const, run: startedRun });
            }
          }),
        run: (runId) =>
          Effect.suspend((): Effect.Effect<RunOutcome, BulkGenerationFailure> => {
            calls.push({ runId });
            if (runId === 'run_outage')
              return Effect.fail(new BulkGenerationFailure({ operation: 'read', cause: 'x' }));
            if (runId !== 'run_1') return Effect.succeed({ kind: 'unavailable' as const });
            return Effect.succeed({
              kind: 'run' as const,
              run: startedRun,
              activeRevision: 'revision-a',
              running: [
                Object.assign(
                  { assetId: 'asset_a', dispatchedAt: new Date('2026-12-01T11:00:01.000Z') },
                  runInternals
                ),
              ],
              failures: [
                {
                  assetId: 'asset_b',
                  failedAt: new Date('2026-12-01T11:00:02.000Z'),
                  failure: Object.assign(
                    {
                      kind: 'targets' as const,
                      targets: [
                        Object.assign(
                          { target: '{"width":1920}', reason: 'processing' as const },
                          runInternals
                        ),
                      ],
                    },
                    runInternals
                  ),
                },
                {
                  assetId: 'asset_c',
                  failedAt: new Date('2026-12-01T11:00:03.000Z'),
                  failure: { kind: 'exhausted' as const },
                },
              ],
            });
          }),
        plan: (request) =>
          Effect.suspend((): Effect.Effect<PlanOutcome, BulkGenerationFailure> => {
            calls.push(request);
            switch (request.idempotencyKey) {
              case 'outage':
                return Effect.fail(new BulkGenerationFailure({ operation: 'create', cause: 'x' }));
              case 'replay':
                return Effect.succeed({ kind: 'replayed' as const, plan });
              case 'conflict':
                return Effect.succeed({
                  kind: 'rejected' as const,
                  reason: 'idempotency-conflict' as const,
                });
              case 'changed':
                return Effect.succeed({
                  kind: 'rejected' as const,
                  reason: 'configuration-changed' as const,
                });
              case 'unknown':
                return Effect.succeed({
                  kind: 'rejected' as const,
                  reason: 'unknown-asset-type' as const,
                });
              default:
                return Effect.succeed({ kind: 'created' as const, plan });
            }
          }),
        inspect: (planId, page) =>
          Effect.suspend((): Effect.Effect<InspectOutcome, BulkGenerationFailure> => {
            calls.push({ planId, ...page });
            if (planId === 'plan_outage')
              return Effect.fail(new BulkGenerationFailure({ operation: 'read', cause: 'x' }));
            if (planId !== 'plan_1') return Effect.succeed({ kind: 'unavailable' as const });
            const next: SummaryKey = { assetType: 'wallpaper', target: '{"width":1920}' };
            return Effect.succeed({
              kind: 'plan' as const,
              plan,
              readiness: 'ready' as const,
              activeRevision: 'revision-a',
              runId: 'run_1',
              summaries: [target('{"width":1280}'), target('{"width":1920}')],
              ...(page.after ? {} : { next }),
            });
          }),
      }),
    }
  );
});
afterAll(async () => {
  await app?.close();
});
const problemType = (name: string) =>
  `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`;
const createPlan = (body: unknown, key?: string) =>
  app.inject({
    method: 'POST',
    url: '/bulk-generation/plans',
    headers: key === undefined ? {} : { 'idempotency-key': key },
    payload: body as object,
  });
const reference = {
  planId: 'plan_1',
  revision: 'revision-a',
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  createdAt: '2026-12-01T10:00:00.000Z',
};

describe('bulk generation plan controls', drivingAdapterUnitTests, () => {
  it('shows the active revision read-only', async () => {
    activated = { revision: 'revision-a', assetTypes: [{ assetType: 'wallpaper', targets: 25 }] };
    const response = await app.inject({ url: '/bulk-generation/configuration' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      revision: 'revision-a',
      assetTypes: [{ assetType: 'wallpaper', targets: 25 }],
    });
    expect(
      (await app.inject({ method: 'PUT', url: '/bulk-generation/configuration' })).statusCode
    ).toBe(404);
  });

  it('reports the configuration unavailable before one is activated', async () => {
    activated = undefined;
    const response = await app.inject({ url: '/bulk-generation/configuration' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ type: problemType('processing-unavailable') });
    expect(response.headers['retry-after']).toBe('5');
  });

  it('creates a plan for Asset types and locates it', async () => {
    calls.length = 0;
    const response = await createPlan({ assetTypes: ['wallpaper'] }, 'create');
    expect(response.statusCode).toBe(201);
    expect(response.headers.location).toBe('/bulk-generation/plans/plan_1');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(reference);
    expect(calls).toEqual([
      { idempotencyKey: 'create', scope: { kind: 'asset-types', assetTypes: ['wallpaper'] } },
    ]);
  });

  it('passes explicit Asset IDs as an explicit scope', async () => {
    calls.length = 0;
    await createPlan({ assetIds: ['asset_a', 'asset_b'] }, 'ids');
    expect(calls).toEqual([
      { idempotencyKey: 'ids', scope: { kind: 'asset-ids', assetIds: ['asset_a', 'asset_b'] } },
    ]);
  });

  it('returns the original response to an equal replay', async () => {
    const response = await createPlan({ assetTypes: ['wallpaper'] }, 'replay');
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual(reference);
  });

  it.each([
    ['conflict', 409, 'idempotency-conflict'],
    ['changed', 409, 'configuration-changed'],
    ['unknown', 422, 'unknown-asset-type'],
    ['outage', 503, 'processing-unavailable'],
  ])('answers a %s rejection with its problem', async (key, status, type) => {
    const response = await createPlan({ assetTypes: ['wallpaper'] }, key);
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.json()).toMatchObject({ type: problemType(type), status });
  });

  it('asks a client to retry a temporary outage later without detail', async () => {
    const response = await createPlan({ assetTypes: ['wallpaper'] }, 'outage');
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body).not.toContain('create');
  });

  it.each([
    ['no idempotency key', { assetTypes: ['wallpaper'] }, undefined],
    ['an empty scope', { assetTypes: [] }, 'key'],
    ['both scopes', { assetTypes: ['wallpaper'], assetIds: ['asset_a'] }, 'key'],
    ['an unknown field', { assetTypes: ['wallpaper'], all: true }, 'key'],
    [
      'more Asset IDs than one plan accepts',
      { assetIds: Array.from({ length: 501 }, (_, index) => `asset_${index}`) },
      'key',
    ],
    ['too many Asset types', { assetTypes: Array.from({ length: 33 }, (_, i) => `t${i}`) }, 'key'],
    ['a non-text Asset ID', { assetIds: [1] }, 'key'],
  ])('rejects %s before planning', async (_name, body, key) => {
    calls.length = 0;
    const response = await createPlan(body, key);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: problemType('invalid-request') });
    expect(calls).toEqual([]);
  });

  it('accepts the largest explicit scope', async () => {
    const assetIds = Array.from({ length: 500 }, (_, index) => `asset_${index}`);
    expect((await createPlan({ assetIds }, 'largest')).statusCode).toBe(201);
  });

  it('shows plan readiness and one page of summaries with only safe plan facts', async () => {
    const response = await app.inject({ url: '/bulk-generation/plans/plan_1?limit=2' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toEqual({
      ...reference,
      state: 'planned',
      readiness: 'ready',
      activeRevision: 'revision-a',
      assets: 3,
      plannedAt: '2026-12-01T10:00:05.000Z',
      runId: 'run_1',
      targets: [target('{"width":1280}'), target('{"width":1920}')],
      nextCursor: expect.any(String),
    });
    for (const secret of Object.values(internals))
      expect(response.body).not.toContain(String(secret));
  });

  it('continues after the cursor of the previous page', async () => {
    const first = (await app.inject({ url: '/bulk-generation/plans/plan_1?limit=2' })).json();
    calls.length = 0;
    const next = await app.inject({
      url: `/bulk-generation/plans/plan_1?limit=2&after=${first.nextCursor}`,
    });
    expect(next.statusCode).toBe(200);
    expect(next.json().nextCursor).toBeUndefined();
    expect(calls).toEqual([
      { planId: 'plan_1', limit: 2, after: { assetType: 'wallpaper', target: '{"width":1920}' } },
    ]);
  });

  it.each([
    ['a malformed cursor', 'after=not-a-cursor'],
    ['a page larger than the maximum', 'limit=101'],
    ['an empty page', 'limit=0'],
    ['an unknown parameter', 'all=true'],
  ])('rejects %s', async (_name, query) => {
    const response = await app.inject({ url: `/bulk-generation/plans/plan_1?${query}` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: problemType('invalid-request') });
  });

  it('reports an unknown plan as not found', async () => {
    const response = await app.inject({ url: '/bulk-generation/plans/plan_missing' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ type: problemType('plan-not-found') });
  });

  it('reports a failed plan read as temporarily unavailable', async () => {
    const response = await app.inject({ url: '/bulk-generation/plans/plan_outage' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ type: problemType('processing-unavailable') });
  });
});

const startPlan = (planId: string, key?: string) =>
  app.inject({
    method: 'POST',
    url: `/bulk-generation/plans/${planId}/start`,
    headers: key === undefined ? {} : { 'idempotency-key': key },
  });
const runReference = {
  runId: 'run_1',
  planId: 'plan_1',
  revision: 'revision-a',
  highWaterMark: 42,
  scope: { assetTypes: ['wallpaper'] },
  state: 'running',
  createdAt: '2026-12-01T11:00:00.000Z',
};

describe('bulk generation run controls', drivingAdapterUnitTests, () => {
  it('starts the exact plan and locates its run', async () => {
    calls.length = 0;
    const response = await startPlan('plan_1', 'start');
    expect(response.statusCode).toBe(201);
    expect(response.headers.location).toBe('/bulk-generation/runs/run_1');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(runReference);
    expect(calls).toEqual([{ idempotencyKey: 'start', planId: 'plan_1' }]);
  });

  it('returns the same run for a plan that was already started', async () => {
    const response = await startPlan('plan_1', 'again');
    expect(response.statusCode).toBe(200);
    expect(response.headers.location).toBe('/bulk-generation/runs/run_1');
    expect(response.json()).toEqual(runReference);
  });

  it('names the unfinished run that overlaps the plan', async () => {
    const response = await startPlan('plan_1', 'overlap');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      type: problemType('overlapping-run'),
      runId: 'run_other',
    });
  });

  it.each([
    ['conflict', 409, 'idempotency-conflict'],
    ['changed', 409, 'configuration-changed'],
    ['planning', 409, 'plan-not-ready'],
    ['missing', 404, 'plan-not-found'],
    ['outage', 503, 'processing-unavailable'],
  ])('answers a %s start with its problem', async (key, status, type) => {
    const response = await startPlan('plan_1', key);
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ type: problemType(type), status });
  });

  it.each([
    ['no idempotency key', 'plan_1', undefined],
    ['a malformed plan ID', 'plan%20one', 'key'],
  ])('rejects a start with %s', async (_name, planId, key) => {
    calls.length = 0;
    const response = await startPlan(planId, key);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ type: problemType('invalid-request') });
    expect(calls).toEqual([]);
  });

  it('shows run progress, running work and safe failure summaries with a recovery path', async () => {
    const response = await app.inject({ url: '/bulk-generation/runs/run_1' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      ...runReference,
      activeRevision: 'revision-a',
      cursor: 7,
      progress: { assets: 10, dispatched: 6, skipped: 1, running: 2, completed: 3, failed: 1 },
      running: [{ assetId: 'asset_a', dispatchedAt: '2026-12-01T11:00:01.000Z' }],
      failures: [
        {
          assetId: 'asset_b',
          failedAt: '2026-12-01T11:00:02.000Z',
          failure: {
            kind: 'targets',
            targets: [{ target: '{"width":1920}', reason: 'processing' }],
          },
        },
        {
          assetId: 'asset_c',
          failedAt: '2026-12-01T11:00:03.000Z',
          failure: { kind: 'exhausted' },
        },
      ],
      recovery: 'new-scoped-plan',
    });
    for (const secret of Object.values(runInternals))
      expect(response.body).not.toContain(String(secret));
  });

  it('reports an unknown run as not found', async () => {
    const response = await app.inject({ url: '/bulk-generation/runs/run_missing' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ type: problemType('run-not-found') });
  });

  it('reports a failed run read as temporarily unavailable', async () => {
    const response = await app.inject({ url: '/bulk-generation/runs/run_outage' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ type: problemType('processing-unavailable') });
  });
});
