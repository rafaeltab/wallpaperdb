import { AnnouncedAssetCapabilitiesSchema } from '@wallpaperdb/events';
import type { OwnerCollection } from './owner-collection.js';

/** What Asset last announced about each Asset, including Profile pictures. It includes ended Assets,
 * whose Wallpapers must stay out of the catalogue. */
export function assetCapabilitiesCollection(origin: string): OwnerCollection {
  return {
    collection: 'asset-capabilities',
    origin,
    toChange: ({ id, revision, snapshot }) => {
      const announced = AnnouncedAssetCapabilitiesSchema.safeParse(snapshot).data;
      if (
        announced === undefined ||
        announced.capabilities.assetId !== id ||
        announced.capabilities.revision !== revision
      )
        return undefined;
      return {
        _tag: 'AssetCapabilitiesAnnounced',
        snapshot: announced.capabilities,
        occurrence: {
          source: 'https://wallpaperdb/asset',
          id: `backfill:${id}:${revision}`,
          occurredAt: announced.announcedAt,
        },
      };
    },
  };
}
