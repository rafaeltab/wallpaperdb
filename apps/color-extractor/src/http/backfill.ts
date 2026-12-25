import type { IncomingHttpHeaders } from 'node:http';
import { registerBackfillRoute } from '@wallpaperdb/backfill';
import { COLOR_ANCHORS_SHA256, COLOR_REFERENCE_COMMIT } from '@wallpaperdb/events';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { type AssetMeasurement, MeasuredAssets } from '../capabilities/analysis/index.js';

/** Matches `AssetColorsSnapshotSchema`, which Gateway reads it with. */
const toSnapshot = ({
  assetId,
  sourceId,
  revision,
  originalSha256,
  measurements,
  measuredAt,
}: AssetMeasurement) => ({
  schemaVersion: 2,
  assetId,
  sourceId,
  revision,
  provenance: {
    referenceCommit: COLOR_REFERENCE_COMMIT,
    anchorsSha256: COLOR_ANCHORS_SHA256,
    originalSha256,
  },
  measurements,
  measuredAt,
});

export function registerColorBackfill(
  app: FastifyInstance,
  token: string | undefined,
  run: <A, E>(
    effect: Effect.Effect<A, E, MeasuredAssets>,
    headers: IncomingHttpHeaders,
    signal: AbortSignal
  ) => Promise<A>
) {
  registerBackfillRoute(app, {
    collection: 'asset-colors',
    token,
    read: ({ after, limit, signal }) =>
      run(
        // One Asset too many shows whether another page follows.
        MeasuredAssets.use((assets) => assets.list({ after, limit: limit + 1 })).pipe(
          Effect.map((found) => {
            const page = found.slice(0, limit);
            return {
              entities: page.map((measurement) => ({
                id: measurement.assetId,
                revision: measurement.revision,
                snapshot: toSnapshot(measurement),
              })),
              nextCursor: found.length > limit ? page.at(-1)?.assetId : undefined,
            };
          })
        ),
        {},
        signal
      ),
  });
}
