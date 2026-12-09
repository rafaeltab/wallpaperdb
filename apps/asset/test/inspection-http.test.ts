import { Effect, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createHttpApp } from '../src/http/index.js';
import { AssetDelivery } from '../src/capabilities/delivery/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import {
  Inspection,
  InspectionFailure,
  type CapabilitySnapshot,
  type MetadataOutcome,
} from '../src/capabilities/inspection/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const snapshot: CapabilitySnapshot = {
  assetId: 'asset_ready',
  revision: '7',
  terminal: false,
  nativeCoverage: [{ width: 3840, height: 2160 }],
  limits: [],
  capabilities: [
    {
      kind: 'original-only',
      format: 'jpg',
      motion: 'static',
      range: 'sdr',
      gamut: null,
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      coverage: [{ nativeIndex: 0, limitsIndex: null }],
    },
  ],
};
const metadata: Record<string, MetadataOutcome> = {
  asset_ready: {
    kind: 'metadata',
    metadata: {
      assetId: 'asset_ready',
      revision: '7',
      readiness: 'original-only',
      width: 3840,
      height: 2160,
      format: 'jpg',
      motion: 'static',
      range: 'sdr',
      gamut: null,
      depth: { kind: 'single', bits: 8 },
      alpha: 'opaque',
      capabilities: snapshot,
    },
  },
  asset_pending: { kind: 'pending', retryAfterSeconds: 12 },
  asset_uninspectable: { kind: 'uninspectable' },
  asset_failed: { kind: 'failed' },
  asset_missing: { kind: 'unavailable' },
};
const calls: string[] = [];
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
      inspectionServices: Layer.succeed(Inspection, {
        run: () => Effect.die('HTTP reads never run inspection'),
        capabilities: (assetId) =>
          Effect.suspend(() => {
            calls.push(`capabilities:${assetId}`);
            if (assetId === 'asset_outage')
              return Effect.fail(new InspectionFailure({ operation: 'describe', cause: 'secret' }));
            if (assetId === 'asset_defect') return Effect.die(new Error('secret defect'));
            return Effect.succeed(
              assetId === 'asset_ready'
                ? { kind: 'capabilities' as const, snapshot }
                : { kind: 'unavailable' as const }
            );
          }),
        metadata: (assetId) =>
          Effect.suspend(() => {
            calls.push(`metadata:${assetId}`);
            const outcome = metadata[assetId];
            return outcome
              ? Effect.succeed(outcome)
              : Effect.fail(new InspectionFailure({ operation: 'describe', cause: 'secret' }));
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

describe('byte-free Asset capability reads', drivingAdapterUnitTests, () => {
  it('returns the complete snapshot publicly without caching it', async () => {
    const response = await app.inject({ method: 'GET', url: '/assets/asset_ready/capabilities' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(snapshot);
  });

  it('maps lifecycle unavailability, dependency outages and defects to safe problems', async () => {
    const missing = await app.inject({ method: 'GET', url: '/assets/asset_gone/capabilities' });
    expect(missing.statusCode).toBe(404);
    expect(missing.headers['retry-after']).toBeUndefined();
    expect(missing.json()).toEqual({
      type: problemType('asset-not-found'),
      title: 'Asset not found',
      status: 404,
    });
    const outage = await app.inject({ method: 'GET', url: '/assets/asset_outage/capabilities' });
    expect(outage.statusCode).toBe(503);
    expect(outage.headers['retry-after']).toBe('5');
    expect(outage.headers['cache-control']).toBe('no-store');
    expect(outage.json().type).toBe(problemType('processing-unavailable'));
    expect(outage.body).not.toContain('secret');
    const defect = await app.inject({ method: 'GET', url: '/assets/asset_defect/capabilities' });
    expect(defect.statusCode).toBe(500);
    expect(defect.json().type).toBe(problemType('generic-server'));
    expect(defect.body).not.toContain('secret');
  });
});

describe('byte-free Default metadata reads', drivingAdapterUnitTests, () => {
  it('returns Default reference facts with explicit unknowns', async () => {
    const response = await app.inject({ method: 'GET', url: '/assets/asset_ready/metadata' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(
      metadata.asset_ready?.kind === 'metadata' && metadata.asset_ready.metadata
    );
    expect(response.json().gamut).toBeNull();
  });

  it.each([
    ['asset_pending', 503, 'metadata-pending', '12'],
    ['asset_uninspectable', 422, 'source-uninspectable', undefined],
    ['asset_failed', 500, 'inspection-failed', undefined],
    ['asset_missing', 404, 'asset-not-found', undefined],
    ['asset_outage', 503, 'processing-unavailable', '5'],
  ] as const)('maps %s to %i %s', async (assetId, status, type, retryAfter) => {
    const response = await app.inject({ method: 'GET', url: `/assets/${assetId}/metadata` });
    expect(response.statusCode).toBe(status);
    expect(response.headers['content-type']).toContain('application/problem+json');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['retry-after']).toBe(retryAfter);
    expect(response.json()).toMatchObject({ type: problemType(type), status });
    expect(response.body).not.toContain('secret');
  });

  it('documents both reads as public operations in OpenAPI', async () => {
    const response = await app.inject({ method: 'GET', url: '/documentation/json' });
    const paths = response.json().paths;
    for (const path of ['/assets/{assetId}/metadata', '/assets/{assetId}/capabilities']) {
      expect(paths[path].get.security).toEqual([]);
      expect(paths[path].get.tags).toEqual(['Delivery']);
    }
    expect(Object.keys(paths['/assets/{assetId}/metadata'].get.responses).sort()).toEqual([
      '200',
      '404',
      '422',
      '500',
      '503',
    ]);
    expect(calls.every((call) => /^(metadata|capabilities):/.test(call))).toBe(true);
  });
});
