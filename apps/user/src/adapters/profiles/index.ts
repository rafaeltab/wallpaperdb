import { context, trace } from '@opentelemetry/api';
import {
  PROFILE_CREATED_SUBJECT,
  ProfileCreatedEventSchema,
  type ProfileCreatedEvent,
  PROFILE_UPDATED_SUBJECT,
  ProfileUpdatedEventSchema,
  type ProfileUpdatedEvent,
} from '@wallpaperdb/events';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { ulid } from 'ulid';
import {
  handleClaims,
  outboxEvents,
  profiles,
  profilePictureAssets,
  profilePictureImports,
  wallpaperOwnership,
} from '../../db/schema.js';
import {
  ProfileStore,
  ProfileUnavailable,
  describeOwnerProfile,
  reject,
  versionConflict,
  type Profile,
  type OwnerProfile,
  type ProfilePolicy,
  type ProfileOutcome,
  type ProfileMutation,
  type ProfileDecision,
  type ProfileQuery,
  type ProfileSnapshot,
} from '../../capabilities/profile/index.js';
import { Database, databaseDiagnostic } from '../database/index.js';
import {
  fencePendingAttachment,
  isPendingAttachment,
  selectedAttachment,
} from '../picture-attachments/transaction.js';
import { recentHistoricalHandles, type ProfileReader } from './history.js';

type Db = Parameters<Parameters<Database['run']>[0]>[0];
class DecisionDefect {
  constructor(readonly cause: unknown) {}
}
class ProfileInvariant extends Error {}

type TraceMetadata = { traceParent: string | null; traceState: string | null };
type Transaction = Parameters<Parameters<Db['transaction']>[0]>[0];
const retentionMs = (policy: ProfilePolicy) => policy.profileEvidenceRetentionDays * 86400000;
const profileClaimConstraints = new Set([
  'profiles_pkey',
  'profiles_handle_lower_idx',
  'handle_claims_pkey',
  'handle_claims_handle_lower_idx',
]);
function uniqueViolation(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current = error;
  while (typeof current === 'object' && current !== null && !visited.has(current)) {
    visited.add(current);
    if (
      'code' in current &&
      current.code === '23505' &&
      'constraint' in current &&
      typeof current.constraint === 'string'
    )
      return profileClaimConstraints.has(current.constraint);
    current = 'cause' in current ? current.cause : null;
  }
  return false;
}
async function aliases(reader: ProfileReader, profileId: string): Promise<OwnerProfile['aliases']> {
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
async function ownerProfile(
  reader: ProfileReader,
  profile: Profile,
  policy: ProfilePolicy,
  now: Date
): Promise<OwnerProfile> {
  const pictureImport = await reader.query.profilePictureImports.findFirst({
    where: eq(profilePictureImports.profileId, profile.id),
    columns: { status: true },
  });
  const activeAliases = await aliases(reader, profile.id);
  const history = await recentHistoricalHandles(reader, profile.id, now, retentionMs(policy));
  const claims = history.length
    ? await reader.query.handleClaims.findMany({
        where: inArray(
          handleClaims.handle,
          history.map((entry) => entry.handle)
        ),
        columns: { handle: true, profileId: true },
      })
    : [];
  return describeOwnerProfile(
    profile,
    activeAliases,
    history,
    claims,
    pictureImport?.status ?? 'complete',
    policy
  );
}
export async function appendProfileEvent(
  tx: Transaction,
  profile: Profile,
  change: ProfileUpdatedEvent['change'] | { type: 'created' },
  now: Date,
  metadata: TraceMetadata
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
    aliases: await aliases(tx, profile.id),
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

export const profileStoreLayer = (policy: ProfilePolicy) =>
  Layer.effect(
    ProfileStore,
    Effect.gen(function* () {
      const database = yield* Database;
      const operation = <A>(name: string, use: (db: Db, metadata: TraceMetadata) => Promise<A>) =>
        Effect.gen(function* () {
          const metadata = yield* Effect.currentSpan.pipe(
            Effect.match({
              onFailure: (): TraceMetadata => ({ traceParent: null, traceState: null }),
              onSuccess: (span): TraceMetadata => ({
                traceParent: `00-${span.traceId}-${span.spanId}-${span.sampled ? '01' : '00'}`,
                traceState: trace.getSpanContext(context.active())?.traceState?.serialize() ?? null,
              }),
            })
          );
          return yield* Effect.tryPromise({
            try: (signal) => database.run((db) => use(db, metadata), signal),
            catch: (cause) =>
              new ProfileUnavailable({
                operation: name,
                cause:
                  cause instanceof DecisionDefect || cause instanceof ProfileInvariant
                    ? cause
                    : databaseDiagnostic(cause),
              }),
          }).pipe(
            Effect.catchTag('ProfileUnavailable', (failure) =>
              failure.cause instanceof DecisionDefect
                ? Effect.die(failure.cause.cause)
                : failure.cause instanceof ProfileInvariant
                  ? Effect.die(failure.cause)
                  : Effect.fail(failure)
            )
          );
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Profile persistence failed', {
              operation: error.operation,
              diagnostic: error.cause,
            })
          ),
          Effect.withSpan(`profiles.store.${name}`)
        );
      const adapter: ProfileStore = {
        read: (profileId, now) =>
          operation('read-profile', (db) =>
            db.transaction(async (tx) => {
              const [profile] = await tx
                .select()
                .from(profiles)
                .where(eq(profiles.id, profileId))
                .for('share');
              return profile ? ownerProfile(tx, profile, policy, now) : null;
            })
          ),
        create: (input) =>
          operation('create-profile', async (db, metadata) => {
            try {
              return await db.transaction(async (tx) => {
                const [raced] = await tx
                  .select()
                  .from(profiles)
                  .where(eq(profiles.id, input.profileId))
                  .for('share');
                if (raced) return ownerProfile(tx, raced, policy, input.now);
                const acceptedAt = new Date(Math.max(input.now.getTime(), Date.now()));
                const [profile] = await tx
                  .insert(profiles)
                  .values({
                    id: input.profileId,
                    displayName: input.displayName,
                    handle: input.handle,
                    version: 1,
                    createdAt: acceptedAt,
                    updatedAt: acceptedAt,
                  })
                  .returning();
                if (!profile) throw new ProfileInvariant('Profile insert returned no row');
                await tx
                  .insert(handleClaims)
                  .values({ handle: input.handle, profileId: input.profileId, kind: 'profile' });
                if (input.imageUrl)
                  await tx.insert(profilePictureImports).values({
                    profileId: input.profileId,
                    sourceUrl: input.imageUrl,
                    createdAt: acceptedAt,
                    nextAttemptAt: acceptedAt,
                  });
                await appendProfileEvent(tx, profile, { type: 'created' }, acceptedAt, metadata);
                return ownerProfile(tx, profile, policy, acceptedAt);
              });
            } catch (cause) {
              if (uniqueViolation(cause)) return null;
              throw cause;
            }
          }),
        transact: (query, decide) =>
          operation('transition-profile', async (db, metadata) => {
            try {
              return await db.transaction(async (tx) => {
                const [current] = await tx
                  .select()
                  .from(profiles)
                  .where(eq(profiles.id, query.profileId))
                  .for('update');
                if (!current) return { outcome: versionConflict(), changed: false };
                const { snapshot, storedAsset } = await loadMutationSnapshot(
                  tx,
                  current,
                  query,
                  policy
                );
                const { profile, observedAt } = snapshot;
                let decision: ProfileDecision;
                try {
                  decision = decide(snapshot);
                } catch (cause) {
                  throw new DecisionDefect(cause);
                }
                if (decision._tag === 'Rejected') return { outcome: decision, changed: false };
                if (decision._tag === 'Unchanged')
                  return {
                    outcome: { _tag: 'Success', profile } satisfies ProfileOutcome,
                    changed: false,
                  };
                const { updated, change } = await applyMutation(
                  tx,
                  current,
                  decision.mutation,
                  observedAt,
                  policy,
                  storedAsset
                );
                await fencePendingAttachment(
                  tx,
                  current.id,
                  decision.mutation.type === 'picture' ? current.pictureAssetId : null
                );
                await appendProfileEvent(tx, updated, change, observedAt, metadata);
                return {
                  outcome: {
                    _tag: 'Success',
                    profile: await ownerProfile(tx, updated, policy, observedAt),
                  } satisfies ProfileOutcome,
                  changed: true,
                };
              });
            } catch (cause) {
              if (cause instanceof ClaimConflict || uniqueViolation(cause))
                return {
                  outcome: reject(
                    'handle-unavailable',
                    'This Handle is already in use; choose another name'
                  ),
                  changed: false,
                };
              throw cause;
            }
          }),
      };
      return adapter;
    })
  );

async function loadMutationSnapshot(
  tx: Transaction,
  current: Profile,
  query: ProfileQuery,
  policy: ProfilePolicy
) {
  const targetClaim = query.handle
    ? await tx.query.handleClaims.findFirst({
        where: eq(handleClaims.handle, query.handle),
      })
    : null;
  const wallpaperOwners = query.wallpaperIds?.length
    ? await tx.query.wallpaperOwnership.findMany({
        where: inArray(wallpaperOwnership.wallpaperId, [...query.wallpaperIds]),
      })
    : [];
  const [importJob] = await tx
    .select()
    .from(profilePictureImports)
    .where(eq(profilePictureImports.profileId, query.profileId))
    .for('update');
  const [asset] = query.assetId
    ? await tx
        .select()
        .from(profilePictureAssets)
        .where(eq(profilePictureAssets.id, query.assetId))
        .for('update')
    : [];
  const attachment = await selectedAttachment(tx, current.id);
  const observedAt = new Date(Math.max(query.now.getTime(), Date.now()));
  const profile = await ownerProfile(tx, current, policy, observedAt);
  const eligibleHandles = (
    await recentHistoricalHandles(tx, current.id, observedAt, retentionMs(policy))
  ).map((entry) => entry.handle);
  const snapshot: ProfileSnapshot = {
    profile,
    pendingAttachment: isPendingAttachment(attachment),
    observedAt,
    eligibleHandles,
    targetClaim: targetClaim ?? null,
    wallpaperOwners,
    asset: asset
      ? {
          id: asset.id,
          profileId: asset.profileId,
          state: asset.state,
          expiresAt: asset.expiresAt,
        }
      : null,
    importJob: importJob ?? null,
  };
  return { snapshot, storedAsset: asset ?? null };
}

class ClaimConflict extends Error {}
function detailsChange(
  current: Profile,
  mutation: Extract<ProfileMutation, { type: 'details' }>
): ProfileUpdatedEvent['change'] {
  return current.displayName !== mutation.displayName &&
    current.biographyMarkdown !== mutation.biographyMarkdown
    ? {
        type: 'profile-details-changed',
        before: {
          displayName: current.displayName,
          biographyMarkdown: current.biographyMarkdown,
        },
        after: {
          displayName: mutation.displayName,
          biographyMarkdown: mutation.biographyMarkdown,
        },
      }
    : current.biographyMarkdown !== mutation.biographyMarkdown
      ? {
          type: 'biography-changed',
          before: current.biographyMarkdown,
          after: mutation.biographyMarkdown,
        }
      : {
          type: 'display-name-changed',
          before: current.displayName,
          after: mutation.displayName,
        };
}

async function applyPictureMutation(
  tx: Transaction,
  current: Profile,
  mutation: Extract<ProfileMutation, { type: 'picture' }>,
  now: Date,
  policy: ProfilePolicy,
  storedAsset: typeof profilePictureAssets.$inferSelect | null
): Promise<Extract<ProfileUpdatedEvent['change'], { type: 'picture-changed' }>> {
  const after = mutation.asset?.id ?? null;
  if (current.pictureAssetId)
    await tx
      .update(profilePictureAssets)
      .set({
        state: 'retired',
        retiredAt: now,
        expiresAt: new Date(now.getTime() + retentionMs(policy)),
      })
      .where(
        and(
          eq(profilePictureAssets.id, current.pictureAssetId),
          eq(profilePictureAssets.profileId, current.id)
        )
      );
  if (mutation.asset)
    await tx
      .update(profilePictureAssets)
      .set({ state: 'active', expiresAt: null })
      .where(
        and(
          eq(profilePictureAssets.id, mutation.asset.id),
          eq(profilePictureAssets.profileId, current.id)
        )
      );
  await tx
    .update(profilePictureImports)
    .set({ status: 'complete', sourceUrl: null, leaseToken: null, leaseUntil: null })
    .where(eq(profilePictureImports.profileId, current.id));
  const asset = mutation.asset ? storedAsset : null;
  if (mutation.asset && asset?.id !== mutation.asset.id)
    throw new ProfileInvariant('Picture decision does not reference its locked asset');
  return {
    type: 'picture-changed',
    before: current.pictureAssetId,
    after,
    source: mutation.source,
    asset: asset
      ? {
          id: asset.id,
          storageBucket: asset.storageBucket,
          storageKey: asset.storageKey,
          mimeType: asset.mimeType,
          width: asset.width,
          height: asset.height,
          fileSizeBytes: asset.fileSizeBytes,
        }
      : null,
  };
}

async function applyMutation(
  tx: Transaction,
  current: Profile,
  mutation: ProfileMutation,
  now: Date,
  policy: ProfilePolicy,
  storedAsset: typeof profilePictureAssets.$inferSelect | null
): Promise<{ updated: Profile; change: ProfileUpdatedEvent['change'] }> {
  const changes: Partial<Profile> = { version: current.version + 1, updatedAt: now };
  let change: ProfileUpdatedEvent['change'];
  switch (mutation.type) {
    case 'details':
      changes.displayName = mutation.displayName;
      changes.biographyMarkdown = mutation.biographyMarkdown;
      change = detailsChange(current, mutation);
      break;
    case 'handle': {
      changes.handle = mutation.handle;
      changes.lastHandleChangedAt = now;
      const [claim] = await tx
        .insert(handleClaims)
        .values({ handle: mutation.handle, profileId: current.id, kind: 'profile' })
        .onConflictDoUpdate({
          target: handleClaims.handle,
          set: {
            kind: 'profile',
            claimGeneration: sql`excluded.claim_generation`,
            createdAt: now,
            expiresAt: null,
          },
          setWhere: and(eq(handleClaims.profileId, current.id), eq(handleClaims.kind, 'alias')),
        })
        .returning();
      if (!claim) throw new ClaimConflict();
      await tx
        .update(handleClaims)
        .set({ kind: 'alias', createdAt: now, expiresAt: null })
        .where(eq(handleClaims.handle, current.handle));
      for (const scheduled of mutation.scheduledAliases)
        await tx
          .update(handleClaims)
          .set({ expiresAt: new Date(scheduled.expiresAt) })
          .where(
            and(eq(handleClaims.handle, scheduled.handle), eq(handleClaims.profileId, current.id))
          );
      change = {
        type: 'handle-changed',
        before: current.handle,
        after: mutation.handle,
        scheduledAliases: mutation.scheduledAliases,
      };
      break;
    }
    case 'reactivate': {
      const [claim] = await tx
        .insert(handleClaims)
        .values({ handle: mutation.handle, profileId: current.id, kind: 'alias', createdAt: now })
        .onConflictDoUpdate({
          target: handleClaims.handle,
          set: { createdAt: now, expiresAt: null },
          setWhere: and(eq(handleClaims.profileId, current.id), eq(handleClaims.kind, 'alias')),
        })
        .returning();
      if (!claim) throw new ClaimConflict();
      change = {
        type: 'alias-reactivated',
        handle: mutation.handle,
        claimGeneration: claim.claimGeneration,
        before: mutation.before,
        after: null,
      };
      break;
    }
    case 'schedule':
      await tx
        .update(handleClaims)
        .set({ expiresAt: mutation.expiresAt })
        .where(
          and(
            eq(handleClaims.handle, mutation.handle),
            eq(handleClaims.profileId, current.id),
            eq(handleClaims.kind, 'alias')
          )
        );
      change = {
        type: 'alias-expiry-scheduled',
        handle: mutation.handle,
        before: null,
        after: mutation.expiresAt.toISOString(),
      };
      break;
    case 'expire':
      await tx
        .delete(handleClaims)
        .where(
          and(
            eq(handleClaims.handle, mutation.handle),
            eq(handleClaims.profileId, current.id),
            eq(handleClaims.kind, 'alias'),
            eq(handleClaims.claimGeneration, mutation.claimGeneration)
          )
        );
      change = {
        type: 'alias-expired',
        handle: mutation.handle,
        claimGeneration: mutation.claimGeneration,
        before: mutation.before,
        after: null,
        reason: mutation.reason,
      };
      break;
    case 'picture':
      change = await applyPictureMutation(tx, current, mutation, now, policy, storedAsset);
      changes.pictureAssetId = change.after;
      break;
  }
  const [updated] = await tx
    .update(profiles)
    .set(changes)
    .where(eq(profiles.id, current.id))
    .returning();
  if (!updated) throw new ProfileInvariant('Locked Profile disappeared');
  return { updated, change };
}

export { clerkIdentitiesLayer } from './clerk.js';
