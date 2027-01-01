import {
  PROFILE_CREATED_SUBJECT,
  ProfileCreatedEventSchema,
  type ProfileCreatedEvent,
  PROFILE_UPDATED_SUBJECT,
  ProfileUpdatedEventSchema,
  type ProfileUpdatedEvent,
} from '@wallpaperdb/events';
import { context, trace } from '@opentelemetry/api';
import { and, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';
import { monotonicFactory } from 'ulid';
import type { OwnerProfile, Profile, PublicProfile } from '../../capabilities/profile/index.js';
import { handleClaims, outboxEvents } from '../../db/schema.js';
import type { DatabaseReader, DatabaseTransaction } from './types.js';

const nextEventUlid = monotonicFactory();

export class ProfileInvariant extends Error {
  readonly _tag = 'ProfileInvariant';
}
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
    orderBy: [handleClaims.createdAt, handleClaims.handle],
  });
  return claims.map(activeAlias);
}

function activeAlias(claim: typeof handleClaims.$inferSelect): OwnerProfile['aliases'][number] {
  return {
    handle: claim.handle,
    claimGeneration: claim.claimGeneration,
    createdAt: claim.createdAt.toISOString(),
    expiresAt: claim.expiresAt?.toISOString() ?? null,
  };
}

/** Read the Profiles and call this in one consistent snapshot. */
export async function publicProfiles(
  reader: DatabaseReader,
  profiles: readonly Profile[]
): Promise<PublicProfile[]> {
  const claims = await reader.query.handleClaims.findMany({
    where: inArray(
      handleClaims.profileId,
      profiles.map(({ id }) => id)
    ),
    orderBy: [handleClaims.createdAt, handleClaims.handle],
  });
  return profiles.map((profile) => {
    const handles = claims.filter(({ profileId }) => profileId === profile.id);
    const current = handles.find(
      ({ handle, kind }) => kind === 'profile' && handle === profile.handle
    );
    if (!current) throw new ProfileInvariant('Current Profile Handle claim is missing');
    return {
      id: profile.id,
      displayName: profile.displayName,
      handle: profile.handle,
      claimGeneration: current.claimGeneration,
      aliases: handles.filter(({ kind }) => kind === 'alias').map(activeAlias),
      biographyMarkdown: profile.biographyMarkdown,
      pictureAssetId: profile.pictureAssetId,
      version: profile.version,
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
    };
  });
}

export async function appendProfileEvent(
  tx: DatabaseTransaction,
  profile: Profile,
  change: ProfileUpdatedEvent['change'] | { type: 'created' },
  now: Date,
  metadata: ProfileEventTraceMetadata
) {
  const [snapshot] = await publicProfiles(tx, [profile]);
  const occurrence = {
    eventId: `evt_${nextEventUlid(now.getTime())}`,
    timestamp: now.toISOString(),
    profile: snapshot,
  };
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
