import { WallpaperSnapshotSchema } from '@wallpaperdb/events';
import type { OwnerCollection } from './owner-collection.js';

/** Wallpaper's published Wallpapers. Like live publications, they stay hidden until their Asset's
 * capabilities are known. */
export function wallpaperCollection(origin: string): OwnerCollection {
  return {
    collection: 'wallpapers',
    origin,
    toChange: ({ id, revision, snapshot }) => {
      const wallpaper = WallpaperSnapshotSchema.safeParse(snapshot).data;
      if (wallpaper === undefined || wallpaper.wallpaperId !== id || wallpaper.version !== revision)
        return undefined;
      return {
        _tag: 'WallpaperPublished',
        wallpaperId: id,
        version: wallpaper.version,
        profileId: wallpaper.contributorId,
        assetId: wallpaper.assetId,
        sourceId: wallpaper.initialAnalysisSourceId,
        occurrence: {
          source: 'https://wallpaperdb/wallpaper',
          id: `backfill:${id}:${revision}`,
          occurredAt: wallpaper.publishedAt,
        },
      };
    },
  };
}
