import type { ProfileUpdatedEvent } from '@wallpaperdb/events';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import {
  describeOwnerProfile,
  type OwnerProfile,
  type Profile,
  type ProfileDecision,
  type ProfileMutation,
  type ProfileOutcome,
  type ProfilePictureHdr,
  type ProfilePolicy,
  type ProfileQuery,
  type ProfileSnapshot,
  ProfileStore,
  ProfileUnavailable,
  reject,
  versionConflict,
} from '../../capabilities/profile/index.js';
import {
  handleClaims,
  pictureAssetCapabilities,
  profilePictureAssets,
  profilePictureImports,
  profiles,
  wallpaperOwnership,
} from '../../db/schema.js';
import {
  activeProfileAliases,
  appendProfileEvent,
  currentTrace,
  Database,
  type DatabaseTransaction,
  databaseDiagnostic,
  endPictureImport,
  fencePendingAttachment,
  isPendingAttachment,
  type ProfileEventTraceMetadata,
  ProfileInvariant,
  retireStoredPicture,
  selectedAttachment,
} from '../database/index.js';
import { type ProfileReader, recentHistoricalHandles } from './history.js';

type Db = Parameters<Parameters<Database['run']>[0]>[0];
class DecisionDefect {
  constructor(readonly cause: unknown) {}
}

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
const hdrFormats = ['avif', 'jpg', 'png', 'webp'] as const;
const hdrMotions = ['static', 'animated'] as const;
const hdrGamuts = ['srgb', 'p3', 'rec2020'] as const;

function decodePictureHdr(row: {
  terminal: boolean;
  hdrFormat: string | null;
  hdrMotion: string | null;
  hdrGamut: string | null;
}): ProfilePictureHdr | undefined {
  if (row.terminal) return undefined;
  const format = hdrFormats.find((value) => value === row.hdrFormat);
  const motion = hdrMotions.find((value) => value === row.hdrMotion);
  const gamut = hdrGamuts.find((value) => value === row.hdrGamut);
  return format && motion && gamut ? { format, motion, gamut } : undefined;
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
  const capability = profile.pictureAssetId
    ? await reader.query.pictureAssetCapabilities.findFirst({
        where: eq(pictureAssetCapabilities.assetId, profile.pictureAssetId),
        columns: { terminal: true, hdrFormat: true, hdrMotion: true, hdrGamut: true },
      })
    : undefined;
  const activeAliases = await activeProfileAliases(reader, profile.id);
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
    policy,
    capability ? decodePictureHdr(capability) : undefined
  );
}

export const profileStoreLayer = (policy: ProfilePolicy) =>
  Layer.effect(
    ProfileStore,
    Effect.gen(function* () {
      const database = yield* Database;
      const operation = <A>(
        name: string,
        use: (db: Db, metadata: ProfileEventTraceMetadata) => Promise<A>
      ) =>
        Effect.gen(function* () {
          const metadata = yield* currentTrace;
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
  tx: DatabaseTransaction,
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
  tx: DatabaseTransaction,
  current: Profile,
  mutation: Extract<ProfileMutation, { type: 'picture' }>,
  now: Date,
  policy: ProfilePolicy,
  storedAsset: typeof profilePictureAssets.$inferSelect | null
): Promise<Extract<ProfileUpdatedEvent['change'], { type: 'picture-changed' }>> {
  const after = mutation.asset?.id ?? null;
  await retireStoredPicture(tx, current, now, policy.profileEvidenceRetentionDays);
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
  await endPictureImport(tx, current.id);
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
  tx: DatabaseTransaction,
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
