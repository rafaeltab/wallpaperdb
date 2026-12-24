import { Context, Data, type Effect } from 'effect';
import type { ProfilePrincipal, ProfileRejection } from '../profile/index.js';

export class ErasureFailure extends Data.TaggedError('ErasureFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

export interface ErasureStore {
  /**
   * One transaction installs the fence, deletes the Profile with its Handle claims, Profile
   * events and other rows about the User, announces the deletion at the next Profile version,
   * and hands every picture over for deletion. Repeating it changes nothing. A User without a
   * Profile gets the fence only.
   */
  begin(profileId: string, now: Date): Effect.Effect<void, ErasureFailure>;
  /** Leases one due identity deletion until leaseUntil. A crashed worker's lease lapses.
   * attempts counts the claims before this one. */
  claimIdentityDeletion(
    now: Date,
    leaseUntil: Date
  ): Effect.Effect<
    { readonly profileId: string; readonly attempts: number } | null,
    ErasureFailure
  >;
  retryIdentityDeletion(profileId: string, at: Date): Effect.Effect<void, ErasureFailure>;
  /** Ends the claims. The fence holds until expiresAt. */
  confirmIdentityDeletion(profileId: string, expiresAt: Date): Effect.Effect<void, ErasureFailure>;
  /** Removes fences that expired at or before now, never one whose identity still exists. */
  removeExpired(now: Date): Effect.Effect<void, ErasureFailure>;
}
export const ErasureStore = Context.Service<ErasureStore>('wallpaperdb.user.erasure.ErasureStore');

/** Succeeds when the identity no longer exists, including when it was already gone. */
export interface IdentityDeletion {
  delete(profileId: string): Effect.Effect<void, ErasureFailure>;
}
export const IdentityDeletion = Context.Service<IdentityDeletion>(
  'wallpaperdb.user.erasure.IdentityDeletion'
);

export type ErasureOutcome = { readonly _tag: 'Accepted' } | ProfileRejection;

export interface Erasures {
  request(principal: ProfilePrincipal): Effect.Effect<ErasureOutcome, ErasureFailure>;
  /** The identity provider reports a deletion that may have started there. */
  identityDeleted(profileId: string): Effect.Effect<void, ErasureFailure>;
  /** Deletes due identities. failed counts those left for a later retry. */
  deleteIdentities(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
  removeExpired(): Effect.Effect<void, ErasureFailure>;
}
export const Erasures = Context.Service<Erasures>('wallpaperdb.user.erasure.Erasures');
