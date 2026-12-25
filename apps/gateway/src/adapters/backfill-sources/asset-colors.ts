import { AssetColorsSnapshotSchema } from '@wallpaperdb/events';
import type { OwnerCollection } from './owner-collection.js';

/** Color Extractor's newest measurement of each Asset. Like live measurements, one waits for the
 * Wallpaper of its Asset. */
export function assetColorsCollection(origin: string): OwnerCollection {
  return {
    collection: 'asset-colors',
    origin,
    toChange: ({ id, revision, snapshot }) => {
      const colors = AssetColorsSnapshotSchema.safeParse(snapshot).data;
      if (colors === undefined || colors.assetId !== id || colors.revision !== revision)
        return undefined;
      return {
        _tag: 'AssetColorsMeasured',
        assetId: id,
        sourceId: colors.sourceId,
        revision: colors.revision,
        descriptor: colors.measurements,
        provenance: colors.provenance,
        occurrence: {
          source: 'https://wallpaperdb/color-extractor',
          id: `backfill:${id}:${revision}`,
          occurredAt: colors.measuredAt,
        },
      };
    },
  };
}
