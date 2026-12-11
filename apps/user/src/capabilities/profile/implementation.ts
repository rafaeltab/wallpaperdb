import { validateProfileMarkdown } from '@wallpaperdb/profile-markdown';
import { Clock, Data, Effect, Layer, Random } from 'effect';
import type {
  OwnerProfile,
  ExternalIdentity,
  PictureAsset,
  Profile,
  ProfileDecision,
  ProfilePolicy,
  ProfilePrincipal,
  ProfileRejection,
  ProfileSnapshot,
  RejectionReason,
} from './contract.js';
import { Identities, ProfileStore, Profiles, ProfileUnavailable } from './contract.js';
import * as messages from './messages.js';

class HandleClaimExhaustedError extends Data.TaggedError('HandleClaimExhaustedError')<{
  readonly message: string;
}> {}

const reserved = new Set([
  'admin',
  'api',
  'color-extractor',
  'documentation',
  'docs',
  'gateway',
  'graphql',
  'help',
  'health',
  'ingestor',
  'login',
  'asset',
  'openapi',
  'profile',
  'profiles',
  'ready',
  'security',
  'settings',
  'sign-in',
  'sign-up',
  'sso-callback',
  'support',
  'tags',
  'upload',
  'user',
  'variant-generator',
  'wallpapers',
]);

export function reject(reason: RejectionReason, message: string): ProfileRejection {
  return { _tag: 'Rejected', reason, message };
}

export function versionConflict() {
  return reject('version-conflict', messages.profileChanged);
}

function normalizeName(value: string) {
  return value.replace(/\s+/gu, ' ').trim();
}

function slugify(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function hash(value: string) {
  let result = 0;
  for (const character of value) result = (result * 31 + character.charCodeAt(0)) >>> 0;
  return result;
}

function collisionHandle(
  base: string,
  minimumLength: number,
  maximumLength: number,
  entropy: number
) {
  const length = Math.min(6, Math.max(1, maximumLength - 2));
  const random = entropy.toString(32).padStart(6, '0').slice(-length);
  if (maximumLength === 1) return random;
  if (maximumLength === 2) return `${base.slice(0, 1)}${random}`;
  const stem = base
    .slice(0, maximumLength - random.length - 1)
    .replace(/-+$/g, '')
    .padEnd(Math.max(1, minimumLength - random.length - 1), '0');
  return `${stem}-${random}`;
}

type PictureAuthorization =
  | { type: 'owner'; expectedVersion: number }
  | { type: 'import'; leaseToken: string };

function authorizePictureAdoption(
  profile: OwnerProfile,
  importJob: ProfileSnapshot['importJob'],
  authorization: PictureAuthorization
): ProfileDecision | undefined {
  if (authorization.type === 'import') {
    if (
      !authorization.leaseToken ||
      !importJob ||
      importJob.leaseToken !== authorization.leaseToken ||
      importJob.status === 'complete' ||
      profile.pictureAssetId !== null
    )
      return { _tag: 'Unchanged' };
  } else if (profile.version !== authorization.expectedVersion) return versionConflict();
  return undefined;
}

function isUnavailableStagedPicture(
  asset: PictureAsset | null,
  profileId: string,
  now: Date
): boolean {
  return (
    !asset ||
    asset.profileId !== profileId ||
    asset.state !== 'staged' ||
    !asset.expiresAt ||
    asset.expiresAt <= now
  );
}

function displayNameRejection(
  displayName: string | undefined,
  limit: number
): ProfileRejection | undefined {
  if (displayName !== undefined) {
    if (!displayName) return reject('invalid-display-name', messages.displayNameBlank);
    if ([...displayName].length > limit)
      return reject('invalid-display-name', messages.displayNameTooLong(limit));
  }
  return undefined;
}

function initialProfileNaming(
  identity: ExternalIdentity,
  profileId: string,
  policy: ProfilePolicy
) {
  const fullName = normalizeName([identity.firstName, identity.lastName].filter(Boolean).join(' '));
  const seed = hash(profileId);
  const fallback = messages.fallbackDisplayName(
    messages.displayNameAdjectives[seed % 4],
    messages.displayNameNouns[Math.floor(seed / 4) % 4]
  );
  const displayName = [...(normalizeName(identity.displayName ?? '') || fullName || fallback)]
    .slice(0, policy.profileDisplayNameMaxLength)
    .join('')
    .trim();
  const slug = (slugify(displayName) || `profile-${seed}`).padEnd(
    policy.profileHandleMinLength,
    '0'
  );
  const base = reserved.has(slug) ? `${slug}-profile` : slug;
  return { displayName, base };
}

export const profilesLayer = (policy: ProfilePolicy) =>
  Layer.effect(
    Profiles,
    Effect.gen(function* () {
      const store = yield* ProfileStore;
      const identities = yield* Identities;
      const adopt = Effect.fn('profiles.adopt-picture')(function* (
        principal: ProfilePrincipal,
        assetId: string | null,
        authorization: PictureAuthorization
      ) {
        if (!principal.profileId) return reject('unauthorized', messages.authenticationRequired);
        const now = new Date(yield* Clock.currentTimeMillis);
        const result = yield* store.transact(
          { profileId: principal.profileId, assetId, now },
          ({ profile, importJob, asset, pendingAttachment, observedAt: now }) => {
            const authorizationOutcome = authorizePictureAdoption(
              profile,
              importJob,
              authorization
            );
            if (authorizationOutcome) return authorizationOutcome;
            if (
              profile.pictureAssetId === assetId &&
              !(assetId === null && pendingAttachment) &&
              (!importJob || importJob.status === 'complete')
            )
              return { _tag: 'Unchanged' };
            if (assetId && isUnavailableStagedPicture(asset, principal.profileId, now))
              return reject('picture-unavailable', messages.stagedPictureUnavailable);
            return {
              _tag: 'Change',
              mutation: {
                type: 'picture',
                asset,
                source:
                  authorization.type === 'import' ? 'clerk-import' : assetId ? 'upload' : 'remove',
              },
            };
          }
        );
        return result.outcome;
      });
      const mutateAlias = Effect.fn('profiles.mutate-alias')(function* (
        principal: ProfilePrincipal,
        requestedHandle: string,
        expectedVersion: number,
        operation: 'reactivate' | 'schedule' | 'expire'
      ) {
        if (!principal.profileId) return reject('unauthorized', messages.authenticationRequired);
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1)
          return reject('invalid-alias-command', messages.expectedVersionNotPositiveInteger);
        const handle = requestedHandle.toLowerCase();
        const now = new Date(yield* Clock.currentTimeMillis);
        const result = yield* store.transact(
          { profileId: principal.profileId, now, handle },
          (snapshot) => {
            if (snapshot.profile.version !== expectedVersion) return versionConflict();
            return decideAlias(snapshot, handle, operation, snapshot.observedAt, policy);
          }
        );
        return result.outcome;
      });
      const changeHandle = Effect.fn('profiles.change-handle')(function* (
        principal: ProfilePrincipal,
        requestedHandle: string,
        expectedVersion: number
      ) {
        if (!principal.profileId) return reject('unauthorized', messages.authenticationRequired);
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1)
          return reject('invalid-handle', messages.expectedVersionNotPositiveInteger);
        const handle = slugify(requestedHandle);
        if (
          handle.length < policy.profileHandleMinLength ||
          handle.length > policy.profileHandleMaxLength
        )
          return reject(
            'invalid-handle',
            messages.handleLengthOutOfRange(
              policy.profileHandleMinLength,
              policy.profileHandleMaxLength
            )
          );
        if (reserved.has(handle)) return reject('invalid-handle', messages.handleReserved);
        const now = new Date(yield* Clock.currentTimeMillis);
        const result = yield* store.transact(
          { profileId: principal.profileId, now, handle },
          ({ profile, targetClaim, observedAt: now }) => {
            if (profile.version !== expectedVersion) return versionConflict();
            if (profile.handle === handle) return { _tag: 'Unchanged' };
            if (profile.lastHandleChangedAt) {
              const nextHandleChangeAt = new Date(
                profile.lastHandleChangedAt.getTime() + 7 * 86400000
              );
              if (now < nextHandleChangeAt)
                return {
                  ...reject('handle-cooldown', messages.handleCooldown),
                  nextHandleChangeAt,
                };
            }
            if (targetClaim && targetClaim.profileId !== principal.profileId)
              return reject('handle-unavailable', messages.handleInUse);
            const retained = profile.aliases.filter(
              (alias) => alias.expiresAt === null && alias.handle !== handle
            );
            retained.push({
              handle: profile.handle,
              claimGeneration: 0,
              createdAt: now.toISOString(),
              expiresAt: null,
            });
            retained.sort(
              (a, b) =>
                a.createdAt.localeCompare(b.createdAt) ||
                (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0)
            );
            const scheduledAliases = retained
              .slice(0, Math.max(0, retained.length - policy.profileRetainedAliasLimit))
              .map((alias) => ({
                handle: alias.handle,
                expiresAt: new Date(now.getTime() + 86400000).toISOString(),
              }));
            return { _tag: 'Change', mutation: { type: 'handle', handle, scheduledAliases } };
          }
        );
        return result.outcome;
      });
      const updateDetails = Effect.fn('profiles.update-details')(function* (
        principal: ProfilePrincipal,
        changes: { displayName?: string; biographyMarkdown?: string },
        expectedVersion: number
      ) {
        if (!principal.profileId) return reject('unauthorized', messages.authenticationRequired);
        const displayName =
          changes.displayName === undefined ? undefined : normalizeName(changes.displayName);
        const nameRejection = displayNameRejection(displayName, policy.profileDisplayNameMaxLength);
        if (nameRejection) return nameRejection;
        const biographyMarkdown = changes.biographyMarkdown;
        let wallpaperIds: string[] = [];
        if (biographyMarkdown !== undefined) {
          const validation = validateProfileMarkdown(biographyMarkdown, {
            maxCharacters: policy.profileBiographyMaxLength,
          });
          if (!validation.valid)
            return reject(
              'invalid-biography',
              validation.errors[0]?.message ?? messages.biographyInvalid
            );
          wallpaperIds = validation.wallpaperIds;
        }
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1)
          return reject('invalid-display-name', messages.expectedVersionNotPositiveInteger);
        const now = new Date(yield* Clock.currentTimeMillis);
        const result = yield* store.transact(
          { profileId: principal.profileId, now, wallpaperIds },
          ({ profile, wallpaperOwners }) => {
            if (profile.version !== expectedVersion) return versionConflict();
            if (
              (displayName === undefined || profile.displayName === displayName) &&
              (biographyMarkdown === undefined || profile.biographyMarkdown === biographyMarkdown)
            )
              return { _tag: 'Unchanged' };
            if (biographyMarkdown !== profile.biographyMarkdown && wallpaperIds.length > 0) {
              if (wallpaperOwners.some((wallpaper) => wallpaper.profileId !== principal.profileId))
                return {
                  ...reject('unavailable-biography-wallpaper', messages.biographyWallpaperNotOwned),
                  retryable: false,
                };
              if (wallpaperOwners.length !== wallpaperIds.length)
                return {
                  ...reject(
                    'unavailable-biography-wallpaper',
                    messages.biographyWallpaperNotAvailable
                  ),
                  retryable: true,
                };
            }
            return {
              _tag: 'Change',
              mutation: {
                type: 'details',
                displayName: displayName ?? profile.displayName,
                biographyMarkdown: biographyMarkdown ?? profile.biographyMarkdown,
              },
            };
          }
        );
        return result.outcome;
      });
      return Profiles.of({
        updateDetails,
        adoptPicture: (principal, assetId, expectedVersion) =>
          adopt(principal, assetId, { type: 'owner', expectedVersion }),
        adoptImportedPicture: (lease, assetId) =>
          adopt(lease, assetId, { type: 'import', leaseToken: lease.leaseToken }),
        changeHandle,
        reactivateAlias: (principal, handle, version) =>
          mutateAlias(principal, handle, version, 'reactivate'),
        scheduleAliasExpiry: (principal, handle, version) =>
          mutateAlias(principal, handle, version, 'schedule'),
        expireAliasImmediately: (principal, handle, version) =>
          mutateAlias(principal, handle, version, 'expire'),
        expireDueAlias: (reference, now) =>
          store
            .transact(
              { profileId: reference.profileId, now, handle: reference.handle },
              ({ profile, targetClaim }) => {
                if (
                  !targetClaim ||
                  targetClaim.profileId !== profile.id ||
                  targetClaim.kind !== 'alias' ||
                  targetClaim.claimGeneration !== reference.claimGeneration ||
                  !targetClaim.expiresAt ||
                  targetClaim.expiresAt > now
                )
                  return { _tag: 'Unchanged' };
                return {
                  _tag: 'Change',
                  mutation: {
                    type: 'expire',
                    handle: reference.handle,
                    claimGeneration: reference.claimGeneration,
                    before: targetClaim.expiresAt.toISOString(),
                    reason: 'scheduled',
                  },
                };
              }
            )
            .pipe(Effect.map((result) => result.changed)),
        ensure: Effect.fn('profiles.ensure')(function* (principal: ProfilePrincipal) {
          if (!principal.profileId) return reject('unauthorized', messages.authenticationRequired);
          const now = new Date(yield* Clock.currentTimeMillis);
          const existing = yield* store.read(principal.profileId, now);
          if (existing) return { _tag: 'Success', profile: existing } as const;
          const identity = yield* identities.getIdentity(principal.profileId);
          const { displayName, base } = initialProfileNaming(identity, principal.profileId, policy);
          for (let attempt = 0; attempt < 100; attempt++) {
            const handle =
              attempt === 0
                ? base
                    .slice(0, policy.profileHandleMaxLength)
                    .replace(/-+$/g, '')
                    .padEnd(policy.profileHandleMinLength, '0')
                : collisionHandle(
                    base,
                    policy.profileHandleMinLength,
                    policy.profileHandleMaxLength,
                    yield* Random.nextIntBetween(0, 32 ** 6)
                  );
            if (reserved.has(handle)) continue;
            const profile = yield* store.create({
              profileId: principal.profileId,
              displayName,
              handle,
              imageUrl: identity.imageUrl ?? null,
              now,
            });
            if (profile) return { _tag: 'Success', profile } as const;
            const raced = yield* store.read(principal.profileId, now);
            if (raced) return { _tag: 'Success', profile: raced } as const;
          }
          return yield* Effect.fail(
            new ProfileUnavailable({
              operation: 'claim-initial-handle',
              cause: new HandleClaimExhaustedError({ message: 'Handle attempts exhausted' }),
            })
          );
        }),
      });
    })
  );

function isOwnedAlias(
  claim: NonNullable<ProfileSnapshot['targetClaim']>,
  profileId: string
): boolean {
  return claim.profileId === profileId && claim.kind === 'alias';
}

function decideAliasReactivation(
  { profile, targetClaim, eligibleHandles }: ProfileSnapshot,
  handle: string,
  policy: ProfilePolicy
): ProfileDecision {
  if (profile.handle === handle) return reject('invalid-alias-command', messages.handleIsCurrent);
  if (!eligibleHandles.includes(handle))
    return reject('ineligible-handle', messages.handleOutsideHistory);
  if (targetClaim && !isOwnedAlias(targetClaim, profile.id))
    return reject('handle-unavailable', messages.handleClaimed);
  if (targetClaim && !targetClaim.expiresAt) return { _tag: 'Unchanged' };
  if (
    profile.aliases.filter((alias) => alias.expiresAt === null).length >=
    policy.profileRetainedAliasLimit
  )
    return reject('alias-limit', messages.noAliasSlot);
  return {
    _tag: 'Change',
    mutation: {
      type: 'reactivate',
      handle,
      before: targetClaim?.expiresAt?.toISOString() ?? null,
    },
  };
}

function decideAlias(
  snapshot: ProfileSnapshot,
  handle: string,
  operation: 'reactivate' | 'schedule' | 'expire',
  now: Date,
  policy: ProfilePolicy
): ProfileDecision {
  if (operation === 'reactivate') return decideAliasReactivation(snapshot, handle, policy);
  const { profile, targetClaim } = snapshot;
  if (!targetClaim || !isOwnedAlias(targetClaim, profile.id))
    return reject('alias-not-found', messages.aliasNotFound);
  if (operation === 'schedule') {
    if (targetClaim.expiresAt) return { _tag: 'Unchanged' };
    return {
      _tag: 'Change',
      mutation: { type: 'schedule', handle, expiresAt: new Date(now.getTime() + 86400000) },
    };
  }
  if (!targetClaim.expiresAt) return reject('alias-not-scheduled', messages.aliasNotScheduled);
  return {
    _tag: 'Change',
    mutation: {
      type: 'expire',
      handle,
      claimGeneration: targetClaim.claimGeneration,
      before: targetClaim.expiresAt.toISOString(),
      reason: 'immediate',
    },
  };
}

/** Resolve all owner-facing limits and historical-handle availability in one place. */
export function describeOwnerProfile(
  profile: Profile,
  aliases: OwnerProfile['aliases'],
  history: Array<{ handle: string; eligibleUntil: string }>,
  claims: readonly { handle: string; profileId: string }[],
  pictureImportStatus: OwnerProfile['pictureImportStatus'],
  policy: ProfilePolicy
): OwnerProfile {
  const retained = new Set(
    aliases.filter((alias) => alias.expiresAt === null).map((alias) => alias.handle)
  );
  const claimedByOthers = new Set(
    claims.filter((claim) => claim.profileId !== profile.id).map((claim) => claim.handle)
  );
  return {
    ...profile,
    aliases,
    pictureImportStatus,
    biographyMaxLength: policy.profileBiographyMaxLength,
    retainedAliasLimit: policy.profileRetainedAliasLimit,
    pictureUploadLimits: {
      maxBytes: policy.profilePictureMaxBytes,
      maxPixels: policy.profilePictureMaxPixels,
      maxDecodedBytes: policy.profilePictureMaxDecodedBytes,
    },
    historicalHandles: history
      .filter((entry) => entry.handle !== profile.handle && !retained.has(entry.handle))
      .map((entry) => ({
        ...entry,
        unavailableReason: claimedByOthers.has(entry.handle)
          ? 'claimed'
          : retained.size >= policy.profileRetainedAliasLimit
            ? 'alias-limit'
            : null,
      })),
  };
}
