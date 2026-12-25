import { createHash } from 'node:crypto';
import { ColorMeasurementsSchema } from '@wallpaperdb/events';
import { Effect, Schema } from 'effect';
import type { ProjectionChange } from '../../capabilities/projection/index.js';
import { type SearchStorage, writeConditionally } from './conditional-write.js';
import { positiveInteger, timestamp, versionOf } from './documents.js';
import { removalResponse } from './tombstones.js';
import { type AssetColorsJoined, measuredColors } from './wallpaper-projection.js';

type AssetColorChange = Extract<
  ProjectionChange,
  { _tag: 'WallpaperPublished' | 'AssetColorsMeasured' }
>;

export const assetColorsIndexMapping = {
  properties: {
    assetId: { type: 'keyword' },
    sourceId: { type: 'keyword' },
    wallpaperId: { type: 'keyword' },
    measured: { type: 'object', enabled: false },
  },
};

/** One Wallpaper reference and the newest measurement meet here, whichever arrives first. */
const assetColors = Schema.Struct({
  assetId: Schema.NonEmptyString,
  sourceId: Schema.NonEmptyString,
  wallpaperId: Schema.optionalKey(Schema.NonEmptyString),
  measured: Schema.optionalKey(
    Schema.Struct({
      ...measuredColors.fields,
      revision: Schema.optionalKey(positiveInteger),
      occurrence: Schema.Struct({
        source: Schema.NonEmptyString,
        id: Schema.NonEmptyString,
        occurredAt: timestamp,
      }),
    }).check(
      Schema.makeFilter(({ descriptor }) => ColorMeasurementsSchema.safeParse(descriptor).success)
    )
  ),
});
type AssetColors = typeof assetColors.Type;

const decode = Schema.decodeUnknownEffect(
  Schema.Struct({
    _index: Schema.NonEmptyString,
    _id: Schema.NonEmptyString,
    _seq_no: Schema.Int,
    _primary_term: Schema.Int,
    _source: assetColors,
  })
);

function next(current: AssetColors | null, change: AssetColorChange): AssetColors | null {
  const { assetId, sourceId } = change;
  const document = current ?? { assetId, sourceId };
  if (change._tag === 'WallpaperPublished')
    return document.wallpaperId === undefined
      ? { ...document, wallpaperId: change.wallpaperId }
      : null;
  const { revision, descriptor, provenance, occurrence } = change;
  const newer =
    document.measured === undefined
      ? true
      : document.measured.revision === undefined
        ? revision > 1 &&
          Date.parse(occurrence.occurredAt) > Date.parse(document.measured.occurrence.occurredAt)
        : revision > document.measured.revision;
  return newer ? { ...document, measured: { revision, descriptor, provenance, occurrence } } : null;
}

/**
 * Keeps this half and returns the joined colors once the Wallpaper reference and the measurement
 * name the same Asset and Source. Replays return the join again, so a projection that stopped
 * between the two documents completes on redelivery.
 */
export const joinAssetColors = Effect.fn('catalogue.storage.join-asset-colors')(function* (
  storage: SearchStorage,
  index: string,
  change: AssetColorChange
) {
  const { assetId, sourceId } = change;
  const { written, document } = yield* writeConditionally(storage, {
    index,
    // Both identities can be as long as a document ID may be.
    id: createHash('sha256')
      .update(JSON.stringify([assetId, sourceId]))
      .digest('hex'),
    decode,
    identifies: (stored) => stored.assetId === assetId && stored.sourceId === sourceId,
    next: (current) => next(current, change),
  });
  const joined: AssetColorsJoined | null =
    document?.wallpaperId === undefined || document.measured === undefined
      ? null
      : {
          _tag: 'AssetColorsJoined',
          wallpaperId: document.wallpaperId,
          assetId,
          sourceId,
          ...document.measured,
          revision: versionOf(document.measured.revision),
        };
  return { written, joined };
});

/** Removes the records of every Source of an Asset. A record that changes meanwhile stays, so whoever
 * writes one checks afterwards whether the Asset has ended. */
export const removeAssetColors = Effect.fn('catalogue.storage.remove-asset-colors')(function* (
  storage: SearchStorage,
  index: string,
  assetId: string
) {
  const result = yield* storage.request(() =>
    storage.client.deleteByQuery({
      index,
      body: { query: { term: { assetId } } },
      conflicts: 'proceed',
      refresh: true,
    })
  );
  return (yield* removalResponse(result.body)).deleted > 0;
});
