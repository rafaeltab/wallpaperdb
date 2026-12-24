import { DateTime, Schema } from 'effect';
import {
  ColorMeasurementsSchema,
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
} from '@wallpaperdb/events';
import { COLOR_UTILITY_VERSION, encodeColorUtilities } from '../../capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../capabilities/projection/index.js';
import { variantDocument, timestamp } from './documents.js';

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
const storedWallpaper = Schema.Struct({
  wallpaperId: Schema.NonEmptyString,
  userId: Schema.optionalKey(Schema.NonEmptyString),
  uploadedAt: Schema.optionalKey(timestamp),
  updatedAt: timestamp,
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
export const storedWallpaperResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    _index: Schema.NonEmptyString,
    _id: Schema.NonEmptyString,
    _seq_no: Schema.Int,
    _primary_term: Schema.Int,
    _source: storedWallpaper,
  })
);
export type StoredWallpaper = typeof storedWallpaper.Type;

/** The first measurement of the Source a Wallpaper was published with. */
export type AssetColorsJoined = Omit<
  Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }>,
  '_tag'
> & { readonly _tag: 'AssetColorsJoined'; readonly wallpaperId: string };
export type WallpaperChange =
  | Extract<ProjectionChange, { _tag: 'WallpaperUploaded' | 'VariantAvailable' | 'ColorsMeasured' }>
  | AssetColorsJoined;

function comparableOrder(order: string): string {
  const separator = order.indexOf('/');
  return order.slice(0, separator - 1) + order.slice(separator);
}

/** Colors of the first Default Source never change, whatever the Asset serves later. */
function acceptsColors(
  { colorSnapshot, colorOrder }: StoredWallpaper,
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

function advanceVariant(
  snapshot: StoredWallpaper,
  { variant }: Extract<WallpaperChange, { _tag: 'VariantAvailable' }>,
  order: string
): Pick<StoredWallpaper, 'variants' | 'variantOrder'> | null {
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

export function nextWallpaper(
  current: StoredWallpaper | null,
  change: WallpaperChange
): StoredWallpaper | null {
  const updatedAt = DateTime.formatIso(DateTime.makeUnsafe(change.occurrence.occurredAt));
  const snapshot: StoredWallpaper = current ?? {
    wallpaperId: change.wallpaperId,
    variants: [],
    updatedAt,
  };
  const order = `${change.occurrence.occurredAt}/${JSON.stringify([change.occurrence.source, change.occurrence.id])}`;
  const advanced = {
    ...snapshot,
    updatedAt: [snapshot.updatedAt, updatedAt].sort()[1],
  };
  switch (change._tag) {
    case 'WallpaperUploaded':
      return snapshot.userId !== undefined
        ? null
        : { ...advanced, userId: change.profileId, uploadedAt: change.uploadedAt };
    case 'VariantAvailable': {
      const variants = advanceVariant(snapshot, change, order);
      return variants && { ...advanced, ...variants };
    }
    case 'AssetColorsJoined':
    case 'ColorsMeasured':
      return acceptsColors(snapshot, change, order)
        ? {
            ...advanced,
            colorOrder: order,
            colorReady: COLOR_UTILITY_VERSION,
            colorSnapshot: {
              descriptor: change.descriptor,
              provenance: change.provenance,
              original:
                change._tag === 'ColorsMeasured'
                  ? change.original
                  : { owner: 'asset', assetId: change.assetId, sourceId: change.sourceId },
            },
          }
        : null;
  }
}

export function completeWallpaper(
  snapshot: StoredWallpaper
): StoredWallpaper & { utilities?: Record<string, number> } {
  return snapshot.colorSnapshot === undefined
    ? snapshot
    : { ...snapshot, utilities: encodeColorUtilities(snapshot.colorSnapshot.descriptor) };
}
