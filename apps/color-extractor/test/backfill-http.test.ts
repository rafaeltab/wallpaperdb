import { backfillPageSchema } from '@wallpaperdb/backfill';
import {
  AssetColorsSnapshotSchema,
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
} from '@wallpaperdb/events';
import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  type AssetMeasurement,
  MeasuredAssets,
  measuredAssetsLayer,
  MeasurementRecords,
} from '../src/capabilities/analysis/index.js';
import { Availability } from '../src/capabilities/availability/index.js';
import { ExtractionUnavailable } from '../src/capabilities/extraction/index.js';
import { createHttpApp } from '../src/http/index.js';
import { measuredSource } from './contracts/measurement-records.js';
import { controlledMeasurements } from './fixtures/controlled-measurements.js';
import { measuredImage } from './fixtures/measurements.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const gateway = { authorization: `Bearer ${token}` };
const red = measuredImage('red');
const measurement: AssetMeasurement = {
  ...red,
  assetId: 'asset_b',
  sourceId: 'source_b',
  revision: 3,
  measuredAt: '2040-01-20T00:00:00.000Z',
};
const availability = Layer.succeed(Availability, {
  health: () => Effect.die('Unexpected health check'),
  ready: () => Effect.die('Unexpected readiness check'),
});

async function open<E>(
  assets: Layer.Layer<MeasuredAssets, E>,
  options: { readonly token?: string } = { token }
) {
  return createHttpApp(
    { nodeEnv: 'test', port: 3007, gatewayBackfillServiceToken: options.token },
    Layer.merge(availability, assets)
  );
}
const listing = (list: MeasuredAssets['list']) => Layer.succeed(MeasuredAssets, { list });
async function request(
  assets: Layer.Layer<MeasuredAssets>,
  options: { readonly headers?: Record<string, string>; readonly token?: string } = { token }
) {
  const app = await open(assets, options);
  try {
    return await app.inject({
      method: 'POST',
      url: '/internal/backfill/asset-colors',
      headers: options.headers ?? gateway,
      payload: { limit: 2 },
    });
  } finally {
    await app.close();
  }
}

describe('Color backfill HTTP adapter', drivingAdapterUnitTests, () => {
  it('serves Gateway current measurements in the shape of their event', async () => {
    const response = await request(listing(() => Effect.succeed([measurement])));
    expect(response.statusCode).toBe(200);
    const page = backfillPageSchema.parse(response.json());
    const snapshot = {
      schemaVersion: 2,
      assetId: 'asset_b',
      sourceId: 'source_b',
      revision: 3,
      provenance: {
        referenceCommit: COLOR_REFERENCE_COMMIT,
        anchorsSha256: COLOR_ANCHORS_SHA256,
        originalSha256: red.originalSha256,
      },
      measurements: red.measurements,
      measuredAt: '2040-01-20T00:00:00.000Z',
    };
    expect(page).toEqual({ entities: [{ id: 'asset_b', revision: 3, snapshot }] });
    expect(AssetColorsSnapshotSchema.parse(page.entities[0]?.snapshot)).toEqual(snapshot);
  });

  it.each([
    ['no Asset was measured', 0, [0]],
    ['the only page is not full', 1, [1]],
    ['exactly the requested number exists', 2, [2]],
    ['one Asset is left after a full page', 3, [2, 1]],
    ['exactly the requested number is left after a full page', 4, [2, 2]],
    ['several full pages precede the last one', 5, [2, 2, 1]],
  ])('serves every Asset once, and then ends, when %s', async (_case, count, sizes) => {
    const records = controlledMeasurements();
    const ids = Array.from({ length: count }, (_, index) => `asset_${index}`);
    for (const id of ids) Effect.runSync(records.record(measuredSource(id), red));
    const app = await open(
      measuredAssetsLayer.pipe(Layer.provide(Layer.succeed(MeasurementRecords, records)))
    );
    try {
      const pages: string[][] = [];
      let cursor: string | undefined;
      do {
        const response = await app.inject({
          method: 'POST',
          url: '/internal/backfill/asset-colors',
          headers: gateway,
          payload: { limit: 2, cursor },
        });
        const page = backfillPageSchema.parse(response.json());
        pages.push(page.entities.map(({ id }) => id));
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      expect(pages.map((page) => page.length)).toEqual(sizes);
      expect(pages.flat()).toEqual(ids);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['a caller without a credential', { headers: {}, token }],
    ['a caller with another credential', { headers: { authorization: 'Bearer other' }, token }],
    ['every caller while no token is configured', { token: undefined }],
  ])('refuses %s without reading measurements', async (_case, options) => {
    const response = await request(
      listing(() => Effect.die('Unauthorized read')),
      options
    );
    expect(response.statusCode).toBe(401);
    expect(response.headers['content-type']).toContain('application/problem+json');
  });

  it('answers 503 without diagnostics when measurements cannot be read', async () => {
    const response = await request(
      listing(() =>
        Effect.fail(new ExtractionUnavailable({ operation: 'newest', cause: 'private cause' }))
      )
    );
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('private');
  });

  it('stays out of the published API documentation', async () => {
    const app = await open(listing(() => Effect.succeed([])));
    try {
      const { paths } = (await app.inject('/documentation/json')).json();
      expect(Object.keys(paths).sort()).toEqual(['/health', '/ready']);
    } finally {
      await app.close();
    }
  });
});
