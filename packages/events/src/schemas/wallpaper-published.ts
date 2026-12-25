import { z } from "zod";
const identity = z.string().min(1).max(256);
/** Wallpaper-owned existence/publication fact. Asset owns Source bytes and public
 * delivery availability. Consumers join those facts independently. */
export const WallpaperPublishedSchema = z
  .object({
    wallpaperId: identity,
    contributorId: identity,
    assetId: identity,
    firstSourceId: identity,
    initialAnalysisSourceId: identity,
    /** Wallpaper's own version. Events published before it existed announce the first one. */
    version: z.number().int().positive().default(1),
  })
  .strict();
export type WallpaperPublished = z.infer<typeof WallpaperPublishedSchema>;

/** A published Wallpaper as Wallpaper currently holds it. `publishedAt` is the time that its
 * `wallpaper.published` event carries. */
export const WallpaperSnapshotSchema = WallpaperPublishedSchema.extend({
  version: z.number().int().positive(),
  publishedAt: z.string().datetime(),
});
export type WallpaperSnapshot = z.infer<typeof WallpaperSnapshotSchema>;
