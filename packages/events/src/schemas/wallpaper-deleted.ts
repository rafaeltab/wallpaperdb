import { z } from "zod";

export const WALLPAPER_DELETED_SUBJECT = "wallpaper.deleted" as const;

/** CloudEvent data. The version is Wallpaper's own and greater than every earlier version of
 * the Wallpaper. The contributor is personal data that no consumer needs here. */
export const WallpaperDeletedSchema = z
  .object({
    wallpaperId: z.string().min(1).max(256),
    version: z.number().int().positive(),
  })
  .strict();

export type WallpaperDeleted = z.infer<typeof WallpaperDeletedSchema>;
