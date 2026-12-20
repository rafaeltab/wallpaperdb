import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BulkGeneration,
  BulkGenerationFailure,
  type InspectOutcome,
  type Plan,
  type PlanOutcome,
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
