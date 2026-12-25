import { DateTime, Schema } from 'effect';
import {
  ColorMeasurementsSchema,
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
} from '@wallpaperdb/events';
import { COLOR_UTILITY_VERSION, encodeColorUtilities } from '../../capabilities/catalogue/index.js';
import type { AssetSnapshot, ProjectionChange } from '../../capabilities/projection/index.js';
import {
  supersedes,
  timestamp,
  variantDocument,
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
  original: Schema.Union([
    Schema.Struct({ owner: Schema.Literal('ingestor'), id: Schema.NonEmptyString }),
    Schema.Struct({
      owner: Schema.Literal('asset'),
      assetId: Schema.NonEmptyString,
      sourceId: Schema.NonEmptyString,
    }),
  ]),
});
const liveWallpaper = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  userId: Schema.optionalKey(Schema.NonEmptyString),
  uploadedAt: Schema.optionalKey(timestamp),
  updatedAt: timestamp,
  asset: Schema.optionalKey(wallpaperAsset),
  variants: Schema.Array(variantDocument),
  variantOrder: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  colorOrder: Schema.optionalKey(Schema.String),
  colorReady: Schema.optionalKey(Schema.Literal(COLOR_UTILITY_VERSION)),
  colorSnapshot: Schema.optionalKey(colorSnapshot),
}).check(
  Schema.makeFilter((document) => {
    if (document.colorSnapshot === undefined)
      return document.colorReady === undefined && document.colorOrder === undefined;
    return (
      document.colorReady === COLOR_UTILITY_VERSION &&
      document.colorOrder !== undefined &&
      (document.colorSnapshot.original.owner === 'asset' ||
        document.colorSnapshot.original.id === document.wallpaperId) &&
      ColorMeasurementsSchema.safeParse(document.colorSnapshot.descriptor).success
    );
  })
);
/** All that remains of a Wallpaper whose Asset ended. It names no contributor and never changes. */
const tombstone = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  deleted: Schema.Literal(true),
  deletedAt: timestamp,
});
const storedWallpaper = Schema.Union([tombstone, liveWallpaper]);
export const storedWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    _index: Schema.NonEmptyString,
    _id: Schema.NonEmptyString,
    _seq_no: Schema.Int,
    _primary_term: Schema.Int,
    _source: storedWallpaper,
  })
);
type LiveWallpaper = typeof liveWallpaper.Type;
export type StoredWallpaper = typeof storedWallpaper.Type;

/** The first measurement of the Source a Wallpaper was published with. */
export type AssetColorsJoined = Omit<
  Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }>,
  '_tag'
> & { readonly _tag: 'AssetColorsJoined'; readonly wallpaperId: string };
/** What a Wallpaper and its Asset are known to be. Only the publication names the contributor. */
interface AssetJoined {
  readonly _tag: 'AssetJoined';
  readonly occurrence: ProjectionChange['occurrence'];
  readonly wallpaperId: string;
  readonly profileId?: string;
  readonly assetId: string;
  readonly snapshot?: AssetSnapshot;
}
export type WallpaperChange =
  | AssetJoined
  | Extract<ProjectionChange, { _tag: 'WallpaperUploaded' | 'VariantAvailable' | 'ColorsMeasured' }>
  | AssetColorsJoined;

function comparableOrder(order: string): string {
  const separator = order.indexOf('/');
  return order.slice(0, separator - 1) + order.slice(separator);
}

/** Colors of the first Default Source never change, whatever the Asset serves later. */
function acceptsColors(
  { colorSnapshot, colorOrder }: LiveWallpaper,
  change: WallpaperChange,
  order: string
): boolean {
  if (colorSnapshot?.original.owner === 'asset') return false;
  return (
    change._tag === 'AssetColorsJoined' ||
    colorOrder === undefined ||
    comparableOrder(colorOrder) < comparableOrder(order)
  );
}

function advanceColors(
  snapshot: LiveWallpaper,
  change: Extract<WallpaperChange, { _tag: 'AssetColorsJoined' | 'ColorsMeasured' }>,
  order: string
): Partial<LiveWallpaper> | null {
  if (!acceptsColors(snapshot, change, order)) return null;
  const { descriptor, provenance } = change;
  return {
    colorOrder: order,
    colorReady: COLOR_UTILITY_VERSION,
    colorSnapshot: {
      descriptor,
      provenance,
      original:
        change._tag === 'ColorsMeasured'
          ? change.original
          : { owner: 'asset', assetId: change.assetId, sourceId: change.sourceId },
    },
  };
}

function advanceVariant(
  snapshot: LiveWallpaper,
  { variant }: Extract<WallpaperChange, { _tag: 'VariantAvailable' }>,
  order: string
): Pick<LiveWallpaper, 'variants' | 'variantOrder'> | null {
  const key = JSON.stringify([variant.width, variant.height, variant.format]);
  const previous = snapshot.variantOrder?.[key];
  if (previous !== undefined && comparableOrder(previous) >= comparableOrder(order)) return null;
  return {
    variants: [
      ...snapshot.variants.filter(
        (existing) =>
          existing.width !== variant.width ||
          existing.height !== variant.height ||
          existing.format !== variant.format
      ),
      variant,
    ],
    variantOrder: { ...snapshot.variantOrder, [key]: order },
  };
}

function advanceAsset(
  { userId, asset }: LiveWallpaper,
  { profileId, assetId, snapshot }: AssetJoined,
  publishedAt: string
): Partial<LiveWallpaper> | null {
  const publishes = userId === undefined && profileId !== undefined;
  const advances =
    asset === undefined || (snapshot !== undefined && supersedes(snapshot, asset.snapshot));
  if (!publishes && !advances) return null;
  return {
    ...(publishes ? { userId: profileId, uploadedAt: publishedAt } : {}),
    ...(advances ? { asset: wallpaperAssetDocument(assetId, snapshot) } : {}),
  };
}

export function endedWallpaper(
  current: StoredWallpaper | null,
  { wallpaperId, deletedAt }: { readonly wallpaperId: string; readonly deletedAt: string }
): StoredWallpaper | null {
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
    case 'WallpaperUploaded':
      return snapshot.userId !== undefined
        ? null
        : { userId: change.profileId, uploadedAt: change.uploadedAt };
    case 'VariantAvailable':
      return advanceVariant(snapshot, change, order);
    case 'AssetJoined':
      return advanceAsset(snapshot, change, changedAt);
    case 'AssetColorsJoined':
    case 'ColorsMeasured':
      return advanceColors(snapshot, change, order);
  }
}

export function nextWallpaper(
  current: StoredWallpaper | null,
  change: WallpaperChange
): LiveWallpaper | null {
  if (current !== null && 'deleted' in current) return null;
  const changedAt = DateTime.formatIso(DateTime.makeUnsafe(change.occurrence.occurredAt));
  const snapshot: LiveWallpaper = current ?? {
    wallpaperId: change.wallpaperId,
    variants: [],
    updatedAt: changedAt,
  };
  const advanced = advance(snapshot, change, changedAt);
  return (
    advanced && {
      ...snapshot,
      updatedAt: [snapshot.updatedAt, changedAt].sort()[1],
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
