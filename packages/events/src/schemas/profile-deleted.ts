import { z } from "zod";

export const PROFILE_DELETED_SUBJECT = "profile.deleted" as const;

/** The Profile version is greater than every earlier version of the Profile, so consumers can
 * reject redelivered snapshots. */
export const ProfileDeletedEventSchema = z
  .object({
    eventId: z.string().min(1),
    eventType: z.literal(PROFILE_DELETED_SUBJECT),
    timestamp: z.string().datetime(),
    profile: z.object({ id: z.string().min(1), version: z.number().int().positive() }).strict(),
  })
  .strict();

export type ProfileDeletedEvent = z.infer<typeof ProfileDeletedEventSchema>;
