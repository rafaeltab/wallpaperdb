import { Context, type Effect, Schema } from 'effect';

/** The authenticated actor. The owner is derived from this value, never a command field. */
export interface ProfilePrincipal {
  readonly profileId: string;
}

export interface ProfilePolicy {
  readonly profileHandleMinLength: number;
  readonly profileHandleMaxLength: number;
  readonly profileDisplayNameMaxLength: number;
  readonly profileBiographyMaxLength: number;
  readonly profileRetainedAliasLimit: number;
  readonly profileEvidenceRetentionDays: number;
  readonly profilePictureMaxBytes: number;
  readonly profilePictureMaxPixels: number;
  readonly profilePictureMaxDecodedBytes: number;
}

export interface Profile {
  id: string;
  displayName: string;
  handle: string;
  biographyMarkdown: string;
  pictureAssetId: string | null;
  version: number;
  lastHandleChangedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** Compact qualified HDR delivery facts for a Profile picture Asset. */
export interface ProfilePictureHdr {
  readonly format: 'avif' | 'jpg' | 'png' | 'webp';
  readonly motion: 'static' | 'animated';
  readonly gamut: 'srgb' | 'p3' | 'rec2020';
}

export interface OwnerProfile extends Profile {
  pictureHdr?: ProfilePictureHdr | null;
  biographyMaxLength: number;
  pictureImportStatus: 'pending' | 'retrying' | 'complete';
  pictureUploadLimits: { maxBytes: number; maxPixels: number; maxDecodedBytes: number };
  aliases: Array<{
    handle: string;
    claimGeneration: number;
    createdAt: string;
    expiresAt: string | null;
  }>;
  retainedAliasLimit: number;
  historicalHandles: Array<{
    handle: string;
    eligibleUntil: string;
    unavailableReason: null | 'claimed' | 'alias-limit';
  }>;
}

/** What everyone may see of a Profile, as its events carry it at the same version. */
export interface PublicProfile {
  readonly id: string;
  readonly displayName: string;
  readonly handle: string;
  readonly claimGeneration: number;
  readonly aliases: OwnerProfile['aliases'];
  readonly biographyMarkdown: string;
  readonly pictureAssetId: string | null;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** `after` is the ID of the last Profile already read. */
export interface PublicProfilePage {
  readonly after: string | undefined;
  readonly limit: number;
}

export interface AliasClaimReference {
  profileId: string;
  handle: string;
  claimGeneration: number;
}

export type RejectionReason =
  | 'unauthorized'
  | 'invalid-display-name'
  | 'invalid-biography'
  | 'unavailable-biography-wallpaper'
  | 'invalid-handle'
  | 'invalid-alias-command'
  | 'ineligible-handle'
  | 'alias-limit'
  | 'alias-not-found'
  | 'alias-not-scheduled'
  | 'handle-unavailable'
  | 'handle-cooldown'
  | 'version-conflict'
  | 'profile-erased';

export interface ProfileRejection {
  readonly _tag: 'Rejected';
  readonly reason: RejectionReason;
  readonly message: string;
  readonly retryable?: boolean;
  readonly nextHandleChangeAt?: Date;
}

export type ProfileOutcome =
  | { readonly _tag: 'Success'; readonly profile: OwnerProfile }
  | ProfileRejection;

export class ProfileUnavailable extends Schema.TaggedError<ProfileUnavailable>()(
  'ProfileUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

export interface ExternalIdentity {
  displayName: string | null;
  firstName: string | null;
  lastName: string | null;
  imageUrl?: string | null;
}

export interface Identities {
  getIdentity(profileId: string): Effect.Effect<ExternalIdentity, ProfileUnavailable>;
}

export const Identities = Context.Service<Identities>('wallpaperdb.user.profile.Identities');

export interface CreateProfile {
  profileId: string;
  displayName: string;
  handle: string;
  imageUrl: string | null;
  now: Date;
}

export interface ProfileSnapshot {
  readonly profile: OwnerProfile;
  readonly pendingAttachment: boolean;
  readonly observedAt: Date;
  readonly targetClaim: {
    profileId: string;
    kind: string;
    claimGeneration: number;
    expiresAt: Date | null;
  } | null;
  readonly eligibleHandles: readonly string[];
  readonly wallpaperOwners: readonly { wallpaperId: string; profileId: string }[];
  readonly importJob: {
    status: 'pending' | 'retrying' | 'complete';
  } | null;
}

export type ProfileMutation =
  | { type: 'details'; displayName: string; biographyMarkdown: string }
  | {
      type: 'handle';
      handle: string;
      scheduledAliases: Array<{ handle: string; expiresAt: string }>;
    }
  | { type: 'reactivate'; handle: string; before: string | null }
  | { type: 'schedule'; handle: string; expiresAt: Date }
  | {
      type: 'expire';
      handle: string;
      claimGeneration: number;
      before: string;
      reason: 'scheduled' | 'immediate';
    }
  | { type: 'picture'; source: 'remove' };

export type ProfileDecision =
  | ProfileRejection
  | { readonly _tag: 'Unchanged' }
  | { readonly _tag: 'Change'; readonly mutation: ProfileMutation };

export interface ProfileQuery {
  readonly profileId: string;
  readonly now: Date;
  readonly handle?: string;
  readonly wallpaperIds?: readonly string[];
}

/**
 * A locked owner snapshot and a pure decision form one transaction. observedAt
 * is captured after acquiring the transaction locks and is never before query.now. The adapter
 * commits each accepted transition with its handle claims, picture state and
 * durable event. A picture removal also fences pending attachment and persists the
 * former Asset's stable deletion command, without contacting Asset or the broker.
 * A rejected or unchanged decision writes nothing. A handle
 * conflict is a rejection; unrelated persistence failures are typed failures.
 * Each accepted transition advances the Profile version exactly once. Read
 * results are detached values, including their mutable Date fields; callers
 * cannot write to persistence by mutating a returned Profile.
 * The decision must not escape its scope or perform external effects.
 * An erased Profile cannot be created or changed: create returns null and transact
 * rejects with profile-erased.
 * listPublic returns live Profiles in a stable ID order. Each Profile, its Handles and its
 * version come from one consistent state.
 */
export interface ProfileStore {
  isErased(profileId: string): Effect.Effect<boolean, ProfileUnavailable>;
  read(profileId: string, now: Date): Effect.Effect<OwnerProfile | null, ProfileUnavailable>;
  listPublic(page: PublicProfilePage): Effect.Effect<readonly PublicProfile[], ProfileUnavailable>;
  create(input: CreateProfile): Effect.Effect<OwnerProfile | null, ProfileUnavailable>;
  transact(
    query: ProfileQuery,
    decide: (snapshot: ProfileSnapshot) => ProfileDecision
  ): Effect.Effect<{ outcome: ProfileOutcome; changed: boolean }, ProfileUnavailable>;
}

export const ProfileStore = Context.Service<ProfileStore>('wallpaperdb.user.profile.ProfileStore');

export interface Profiles {
  listPublic(page: PublicProfilePage): Effect.Effect<readonly PublicProfile[], ProfileUnavailable>;
  ensure(principal: ProfilePrincipal): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  removePicture(
    principal: ProfilePrincipal,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  changeHandle(
    principal: ProfilePrincipal,
    requestedHandle: string,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  reactivateAlias(
    principal: ProfilePrincipal,
    requestedHandle: string,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  scheduleAliasExpiry(
    principal: ProfilePrincipal,
    requestedHandle: string,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  expireAliasImmediately(
    principal: ProfilePrincipal,
    requestedHandle: string,
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
  expireDueAlias(
    reference: AliasClaimReference,
    now: Date
  ): Effect.Effect<boolean, ProfileUnavailable>;
  updateDetails(
    principal: ProfilePrincipal,
    changes: { displayName?: string; biographyMarkdown?: string },
    expectedVersion: number
  ): Effect.Effect<ProfileOutcome, ProfileUnavailable>;
}

export const Profiles = Context.Service<Profiles>('wallpaperdb.user.profile.Profiles');
