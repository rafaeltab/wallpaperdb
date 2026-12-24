import { z } from "zod";
import { OwnerValueSchema } from "./asset-commands.js";

const commandId = z.string().min(1).max(128);

/** The stream belongs to a NATS account that only User and Wallpaper can use, and keeps messages
 * for at most 7 days. User may publish only the command and Wallpaper only the result. The
 * subjects stay outside `wallpaper.>`, which the WALLPAPER stream captures. Each subject is also
 * the CloudEvent type. */
export const CONTRIBUTOR_ERASURE_STREAM = "CONTRIBUTOR_ERASURE" as const;
export const ERASE_CONTRIBUTOR_SUBJECT = "contributor.commands.erase" as const;
export const CONTRIBUTOR_ERASED_SUBJECT = "contributor.results.erased" as const;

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
