import {
  CONTRIBUTOR_ERASED_SUBJECT,
  ContributorErasedSchema,
  ERASE_CONTRIBUTOR_SUBJECT,
  EraseContributorSchema,
} from '@wallpaperdb/events/schemas';
import { z } from 'zod';
import type { EraseContributor, ErasureResult } from '../../capabilities/deletion/index.js';

const identity = z.string().min(1).max(256);
const source = 'https://wallpaperdb/wallpaper';
const command = z
  .object({
    specversion: z.literal('1.0'),
    id: identity,
    source: z.literal('https://wallpaperdb/user'),
    type: z.literal(ERASE_CONTRIBUTOR_SUBJECT),
    time: z.string().datetime(),
    datacontenttype: z.literal('application/json'),
    correlationid: identity.optional(),
    causationid: identity.optional(),
    causationsource: z.string().url().optional(),
    traceparent: z.string().max(128).optional(),
    tracestate: z.string().max(512).optional(),
    data: EraseContributorSchema,
  })
  .strict();

function parse(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  } catch {
    return undefined;
  }
}

export function decodeEraseContributor(bytes: Uint8Array): EraseContributor | null {
  const { success, data: event } = command.safeParse(parse(bytes));
  if (!success) return null;
  return {
    ...event.data,
    occurrence: {
      id: event.id,
      source: event.source,
      ...(event.traceparent ? { traceparent: event.traceparent } : {}),
      ...(event.tracestate ? { tracestate: event.tracestate } : {}),
    },
  };
}

/** Repeats of a result are the same occurrence. */
export function contributorErasedEvent(result: ErasureResult) {
  const { id: causationid, source: causationsource, ...trace } = result.occurrence;
  return {
    specversion: '1.0',
    id: `contributor-erased:${result.commandId}`,
    source,
    type: CONTRIBUTOR_ERASED_SUBJECT,
    time: result.completedAt.toISOString(),
    datacontenttype: 'application/json',
    correlationid: result.commandId,
    causationid,
    causationsource,
    ...trace,
    data: ContributorErasedSchema.parse({
      commandId: result.commandId,
      deletedWallpapers: result.deletedWallpapers,
    }),
  };
}
