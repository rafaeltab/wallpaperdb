import { z } from "zod";
import { OwnerValueSchema } from "./asset-commands.js";

const commandId = z.string().min(1).max(128);

/** User commands Wallpaper over the WALLPAPER stream, which already captures `wallpaper.>`, so
 * both messages share that stream's retention. */
export const ERASE_CONTRIBUTOR_SUBJECT = "wallpaper.commands.erase-contributor" as const;
export const CONTRIBUTOR_ERASED_SUBJECT = "wallpaper.results.contributor-erased" as const;

/** CloudEvent data. */
export const EraseContributorSchema = z
  .object({ commandId, contributorId: OwnerValueSchema })
  .strict();

/** CloudEvent data confirming that the contributor is fenced and has no Wallpapers left. The
 * command ID identifies the erasure without naming the contributor. A repeated command
 * repeats the first count. */
export const ContributorErasedSchema = z
  .object({ commandId, deletedWallpapers: z.number().int().nonnegative() })
  .strict();

export type EraseContributor = z.infer<typeof EraseContributorSchema>;
export type ContributorErased = z.infer<typeof ContributorErasedSchema>;
