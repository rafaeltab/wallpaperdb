import { DateTime, Schema } from 'effect';
import {
  ColorMeasurementsSchema,
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
} from '@wallpaperdb/events';
import { COLOR_UTILITY_VERSION, encodeColorUtilities } from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot, ProjectionChange } from '../../capabilities/projection/index.js';
import {
  positiveInteger,
  supersedes,
  timestamp,
  versionOf,
  wallpaperAsset,
  wallpaperAssetDocument,
} from './documents.js';
import { outputDocuments } from './rendition-filter.js';

export const measuredColors = Schema.Struct({
  descriptor: Schema.Struct({
    version: Schema.String,
    sampleCount: Schema.Int,
    layers: Schema.Array(
      Schema.Struct({
        cutoff: Schema.Number,
        coverage: Schema.Array(Schema.Int),
        quality: Schema.Array(Schema.Number),
      })
    ),
    named: Schema.Record(
      Schema.String,
      Schema.Struct({ coverage: Schema.Int, quality: Schema.Number })
    ),
  }),
  provenance: Schema.Struct({
    referenceCommit: Schema.String.check(
      Schema.makeFilter((value) => value === COLOR_REFERENCE_COMMIT)
    ),
    anchorsSha256: Schema.String.check(
      Schema.makeFilter((value) => value === COLOR_ANCHORS_SHA256)
    ),
    originalSha256: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  }),
});
const colorSnapshot = Schema.Struct({
  ...measuredColors.fields,
  original: Schema.Struct({
    owner: Schema.Literal('asset'),
    assetId: Schema.NonEmptyString,
    sourceId: Schema.NonEmptyString,
  }),
});
const liveWallpaper = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  userId: Schema.optionalKey(Schema.NonEmptyString),
  uploadedAt: Schema.optionalKey(timestamp),
  /** Wallpaper's version of the publication. Asset's revision is part of `asset`. */
  wpVer: Schema.optionalKey(positiveInteger),
  updatedAt: timestamp,
  asset: Schema.optionalKey(wallpaperAsset),
  colorOrder: Schema.optionalKey(Schema.String),
  colorReady: Schema.optionalKey(Schema.Literal(COLOR_UTILITY_VERSION)),
  colorSnapshot: Schema.optionalKey(colorSnapshot),
  /** Color Extractor's revision of the snapshot of an Asset. */
  colorVer: Schema.optionalKey(positiveInteger),
}).check(
  Schema.makeFilter((document) => {
    if (document.colorSnapshot === undefined)
      return document.colorReady === undefined && document.colorOrder === undefined;
    return (
      document.colorReady === COLOR_UTILITY_VERSION &&
      document.colorOrder !== undefined &&
      ColorMeasurementsSchema.safeParse(document.colorSnapshot.descriptor).success
    );
  })
);
/** All that remains of a deleted Wallpaper. It names no contributor and never changes. */
const tombstone = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  deleted: Schema.Literal(true),
  deletedAt: timestamp,
});
const storedWallpaper = Schema.Union([tombstone, liveWallpaper]);
const storedFields = {
  _index: Schema.NonEmptyString,
  _id: Schema.NonEmptyString,
  _seq_no: Schema.Int,
  _primary_term: Schema.Int,
};
export const storedWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: storedWallpaper })
);
const deletableWallpaper = Schema.Union([
  tombstone,
  Schema.Struct({ wallpaperId: Schema.NonEmptyString }),
]);
/** A deletion must also succeed for a document that this version can no longer project onto. */
export const deletableWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ ...storedFields, _source: deletableWallpaper })
);
type LiveWallpaper = typeof liveWallpaper.Type;
export type StoredWallpaper = typeof storedWallpaper.Type;

/** The newest measurement of the Source a Wallpaper was published with. */
export type AssetColorsJoined = Omit<
  Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }>,
  '_tag'
> & { readonly _tag: 'AssetColorsJoined'; readonly wallpaperId: string };
/** What a Wallpaper and its Asset are known to be. Only the publication names the contributor. */
interface AssetJoined {
  readonly _tag: 'AssetJoined';
  readonly occurrence: ProjectionChange['occurrence'];
  readonly wallpaperId: string;
  readonly publication?: { readonly version: number; readonly profileId: string };
  readonly assetId: string;
  readonly snapshot?: AssetSnapshot;
  /** The snapshot can be newer than the occurrence that completes the join. */
  readonly announcedAt?: string;
}
export type WallpaperChange = AssetJoined | AssetColorsJoined;

/** Only a higher revision replaces the stored colors of the Asset's first Default Source. */
function advanceColors(
  snapshot: LiveWallpaper,
  change: AssetColorsJoined,
  order: string
): Partial<LiveWallpaper> | null {
  if (snapshot.colorSnapshot !== undefined && change.revision <= versionOf(snapshot.colorVer))
    return null;
  const { descriptor, provenance } = change;
  return {
    colorOrder: order,
    colorReady: COLOR_UTILITY_VERSION,
    colorVer: change.revision,
    colorSnapshot: {
      descriptor,
      provenance,
      original: { owner: 'asset', assetId: change.assetId, sourceId: change.sourceId },
    },
  };
}

function advanceAsset(
  { userId, wpVer, asset }: LiveWallpaper,
  { publication, assetId, snapshot }: AssetJoined,
  publishedAt: string
): Partial<LiveWallpaper> | null {
  const publishes =
    publication !== undefined && (userId === undefined || publication.version > versionOf(wpVer));
  const advances =
    asset === undefined || (snapshot !== undefined && supersedes(snapshot, asset.snapshot));
  if (!publishes && !advances) return null;
  return {
    ...(publishes
      ? { userId: publication.profileId, uploadedAt: publishedAt, wpVer: publication.version }
      : {}),
    ...(advances ? { asset: wallpaperAssetDocument(assetId, snapshot) } : {}),
  };
}

export function endedWallpaper(
  current: typeof deletableWallpaper.Type | null,
  { wallpaperId, deletedAt }: { readonly wallpaperId: string; readonly deletedAt: string }
): typeof tombstone.Type | null {
  return current !== null && 'deleted' in current
    ? null
    : { wallpaperId, deleted: true, deletedAt };
}

function advance(
  snapshot: LiveWallpaper,
  change: WallpaperChange,
  changedAt: string
): Partial<LiveWallpaper> | null {
  const order = `${change.occurrence.occurredAt}/${JSON.stringify([change.occurrence.source, change.occurrence.id])}`;
  switch (change._tag) {
    case 'AssetJoined':
      return advanceAsset(snapshot, change, changedAt);
    case 'AssetColorsJoined':
      return advanceColors(snapshot, change, order);
  }
}

const isoTime = (time: string) => DateTime.formatIso(DateTime.makeUnsafe(time));

export function nextWallpaper(
  current: StoredWallpaper | null,
  change: WallpaperChange
): LiveWallpaper | null {
  if (current !== null && 'deleted' in current) return null;
  const changedAt = isoTime(change.occurrence.occurredAt);
  const announcedAt =
    change._tag === 'AssetJoined' && change.announcedAt !== undefined
      ? isoTime(change.announcedAt)
      : changedAt;
  const snapshot: LiveWallpaper = current ?? {
    wallpaperId: change.wallpaperId,
    updatedAt: changedAt,
  };
  const advanced = advance(snapshot, change, changedAt);
  return (
    advanced && {
      ...snapshot,
      updatedAt: [snapshot.updatedAt, changedAt, announcedAt].sort()[2],
      ...advanced,
    }
  );
}

/** Adds what is only searched. Every write derives it again from the stored facts. */
export function completeWallpaper(wallpaper: StoredWallpaper): object {
  if ('deleted' in wallpaper) return wallpaper;
  const { asset, colorSnapshot } = wallpaper;
  return {
    ...wallpaper,
    ...(asset?.snapshot && { asset: { ...asset, outputs: outputDocuments(asset.snapshot) } }),
    ...(colorSnapshot && { utilities: encodeColorUtilities(colorSnapshot.descriptor) }),
  };
}
