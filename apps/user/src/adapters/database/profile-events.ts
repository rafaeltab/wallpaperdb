import {
  PROFILE_CREATED_SUBJECT,
  ProfileCreatedEventSchema,
  type ProfileCreatedEvent,
  PROFILE_UPDATED_SUBJECT,
  ProfileUpdatedEventSchema,
  type ProfileUpdatedEvent,
} from '@wallpaperdb/events';
import { context, trace } from '@opentelemetry/api';
import { and, eq } from 'drizzle-orm';
import { Effect } from 'effect';
import { ulid } from 'ulid';
import type { OwnerProfile, Profile } from '../../capabilities/profile/index.js';
import { handleClaims, outboxEvents } from '../../db/schema.js';
import type { DatabaseReader, DatabaseTransaction } from './types.js';

export class ProfileInvariant extends Error {}
export type ProfileEventTraceMetadata = {
  readonly traceParent: string | null;
  readonly traceState: string | null;
};

/** The span that asks for a durable effect, for the work that continues from it. */
export const currentTrace = Effect.currentSpan.pipe(
  Effect.match({
    onFailure: (): ProfileEventTraceMetadata => ({ traceParent: null, traceState: null }),
    onSuccess: (span): ProfileEventTraceMetadata => ({
      traceParent: `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`,
      traceState: trace.getSpanContext(context.active())?.traceState?.serialize() ?? null,
    }),
  })
);

export async function activeProfileAliases(
  reader: DatabaseReader,
  profileId: string
): Promise<OwnerProfile['aliases']> {
  const claims = await reader.query.handleClaims.findMany({
    where: and(eq(handleClaims.profileId, profileId), eq(handleClaims.kind, 'alias')),
    columns: { handle: true, claimGeneration: true, createdAt: true, expiresAt: true },
    orderBy: [handleClaims.createdAt, handleClaims.handle],
  });
  return claims.map((claim) => ({
    ...claim,
    createdAt: claim.createdAt.toISOString(),
    expiresAt: claim.expiresAt?.toISOString() ?? null,
  }));
}

export async function appendProfileEvent(
  tx: DatabaseTransaction,
  profile: Profile,
  change: ProfileUpdatedEvent['change'] | { type: 'created' },
  now: Date,
  metadata: ProfileEventTraceMetadata
) {
  const claim = await tx.query.handleClaims.findFirst({
    where: and(
      eq(handleClaims.handle, profile.handle),
      eq(handleClaims.profileId, profile.id),
      eq(handleClaims.kind, 'profile')
    ),
  });
  if (!claim) throw new ProfileInvariant('Current Profile Handle claim is missing');
  const snapshot = {
    id: profile.id,
    displayName: profile.displayName,
    handle: profile.handle,
    claimGeneration: claim.claimGeneration,
    aliases: await activeProfileAliases(tx, profile.id),
    biographyMarkdown: profile.biographyMarkdown,
    pictureAssetId: profile.pictureAssetId,
    version: profile.version,
    createdAt: profile.createdAt.toISOString(),
    updatedAt: profile.updatedAt.toISOString(),
  };
  const occurrence = { eventId: `evt_${ulid()}`, timestamp: now.toISOString(), profile: snapshot };
  const event: ProfileCreatedEvent | ProfileUpdatedEvent =
    change.type === 'created'
      ? ProfileCreatedEventSchema.parse({
          ...occurrence,
          eventType: PROFILE_CREATED_SUBJECT,
          change,
        })
      : ProfileUpdatedEventSchema.parse({
          ...occurrence,
          eventType: PROFILE_UPDATED_SUBJECT,
          change,
        });
  await tx.insert(outboxEvents).values({
    id: event.eventId,
    subject: event.eventType,
    aggregateId: profile.id,
    payload: event,
    createdAt: now,
    ...metadata,
  });
}
