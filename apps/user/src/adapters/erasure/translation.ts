import {
  CONTRIBUTOR_ERASED_SUBJECT,
  ContributorErasedSchema,
  ERASE_CONTRIBUTOR_SUBJECT,
  ERASE_OWNER_TYPE,
  EraseContributorSchema,
  EraseOwnerSchema,
} from '@wallpaperdb/events/schemas';
import { z } from 'zod';
import type { ErasureCommand, ErasureConfirmation } from '../../capabilities/erasure/index.js';

const source = 'https://wallpaperdb/user';
const identity = z.string().min(1).max(256);
const contributorErased = z
  .object({
    specversion: z.literal('1.0'),
    id: identity,
    source: z.literal('https://wallpaperdb/wallpaper'),
    type: z.literal(CONTRIBUTOR_ERASED_SUBJECT),
    time: z.string().datetime(),
    datacontenttype: z.literal('application/json'),
    correlationid: identity.optional(),
    causationid: identity,
    causationsource: z.literal(source),
    traceparent: z.string().max(128).optional(),
    tracestate: z.string().max(512).optional(),
    data: ContributorErasedSchema,
  })
  .strict();

/** Asset answers each occurrence of a command only once, so every attempt is a new occurrence of the
 * same command. The Profile ID is only in the data. */
export function erasureCommandEvent(
  { id: commandId, target, profileId, correlationId, attempts, trace }: ErasureCommand,
  at: Date
) {
  const envelope = {
    specversion: '1.0',
    id: `${commandId}:${attempts}`,
    source,
    time: at.toISOString(),
    datacontenttype: 'application/json',
    correlationid: correlationId,
    ...(trace.traceParent ? { traceparent: trace.traceParent } : {}),
    ...(trace.traceState ? { tracestate: trace.traceState } : {}),
  };
  return target === 'wallpapers'
    ? {
        ...envelope,
        type: ERASE_CONTRIBUTOR_SUBJECT,
        data: EraseContributorSchema.parse({ commandId, contributorId: profileId }),
      }
    : {
        ...envelope,
        type: ERASE_OWNER_TYPE,
        data: EraseOwnerSchema.parse({
          commandId,
          applicationReference: commandId,
          ownerSubject: profileId,
        }),
      };
}

export function decodeContributorErased(bytes: Uint8Array) {
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  const parsed = contributorErased.safeParse(input);
  if (!parsed.success) return null;
  const { data, ...context } = parsed.data;
  const confirmation: ErasureConfirmation = {
    commandId: data.commandId,
    target: 'wallpapers',
    deletedWallpapers: data.deletedWallpapers,
  };
  return { confirmation, context };
}
