import { Context, Data, type Effect } from 'effect';
import type { ProfilePrincipal, ProfileRejection } from '../profile/index.js';

export class ErasureFailure extends Data.TaggedError('ErasureFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** What a command removes: Wallpaper owns the Wallpapers, Asset owns the Assets. */
export type ErasureTarget = 'wallpapers' | 'assets';

export interface ErasureCommand {
  readonly id: string;
  readonly target: ErasureTarget;
  readonly profileId: string;
  /** The same for every command of one erasure. Random, like the command's own identity. */
  readonly correlationId: string;
  /** Counts the claims before this one. */
  readonly attempts: number;
  /** The trace that made the command. */
  readonly trace: { readonly traceParent: string | null; readonly traceState: string | null };
}

/** Asset's own count misses the Assets that other commands deleted first, so it isn't used. */
export type ErasureConfirmation =
  | {
      readonly commandId: string;
      readonly target: 'wallpapers';
      /** What this command deleted. */
      readonly deletedWallpapers: number;
    }
  | { readonly commandId: string; readonly target: 'assets' };

/** Progress that names nobody. */
export interface ErasureReceipt {
  /** The total of every confirmed command. Null until the first confirmation. */
  readonly deletedWallpapers: number | null;
  /** No Asset is available any more. Their bytes may still have to be reclaimed. */
  readonly assetsWithdrawn: boolean;
  readonly identityDeleted: boolean;
  /** Set once the identity is gone and Wallpaper and Asset confirmed every command. */
  readonly completedAt: Date | null;
}

export interface ErasureStore {
  /**
   * One transaction installs the fence, deletes the Profile with its Handle claims, Profile
   * events and other rows about the User, announces the deletion at the next Profile version,
   * hands every picture over for deletion, creates the receipt and makes one command for each
   * target due. Repeating it changes nothing. A User without a Profile gets everything but the
   * announcement.
   *
   * A token hash is added to the receipt either way. Only the newest receiptTokenLimit hashes of
   * a receipt work.
   */
  begin(profileId: string, now: Date, tokenHash?: string): Effect.Effect<void, ErasureFailure>;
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
  /** Ends the claims and makes a new command for each target due, so that both services fence the
   * User again now that nobody can sign in. The fence holds until expiresAt. Repeating it changes
   * nothing. */
  confirmIdentityDeletion(
    profileId: string,
    now: Date,
    expiresAt: Date
  ): Effect.Effect<void, ErasureFailure>;
  /** Leases one due command until leaseUntil, like claimIdentityDeletion. */
  claimCommand(now: Date, leaseUntil: Date): Effect.Effect<ErasureCommand | null, ErasureFailure>;
  /** Does nothing when the command was confirmed or replaced meanwhile. */
  postponeCommand(commandId: string, until: Date): Effect.Effect<void, ErasureFailure>;
  /** Forgets the command, records its result on the receipt, and completes the receipt when it was the
   * last one of an erasure whose identity is gone. false means that the command is unknown, for
   * example because it was already confirmed. */
  confirmCommand(
    confirmation: ErasureConfirmation,
    now: Date
  ): Effect.Effect<boolean, ErasureFailure>;
  /** Gives a command a new identity, due at retryAt. false means that it is unknown. */
  replaceCommand(commandId: string, retryAt: Date): Effect.Effect<boolean, ErasureFailure>;
  receipt(tokenHash: string): Effect.Effect<ErasureReceipt | null, ErasureFailure>;
  /** Removes fences that expired at or before now, never one with an existing identity or an
   * unconfirmed command. Then removes receipts completed at or before completedBefore that no
   * fence needs any more. */
  removeExpired(now: Date, completedBefore: Date): Effect.Effect<void, ErasureFailure>;
}
export const ErasureStore = Context.Service<ErasureStore>('wallpaperdb.user.erasure.ErasureStore');

/** Succeeds when the identity no longer exists, including when it was already gone. */
export interface IdentityDeletion {
  delete(profileId: string): Effect.Effect<void, ErasureFailure>;
}
export const IdentityDeletion = Context.Service<IdentityDeletion>(
  'wallpaperdb.user.erasure.IdentityDeletion'
);

/** Success means that the command is stored for its owner. It is not a confirmation, and a stored
 * command can still be lost, so commands are sent again until they are confirmed. */
export interface ErasureCommands {
  send(command: ErasureCommand): Effect.Effect<void, ErasureFailure>;
}
export const ErasureCommands = Context.Service<ErasureCommands>(
  'wallpaperdb.user.erasure.ErasureCommands'
);

/** Tokens are random and cannot be guessed. Only the hash may be stored. */
export interface ReceiptTokens {
  issue(): Effect.Effect<{ readonly token: string; readonly hash: string }>;
  /** Null for anything that issue() cannot have returned. */
  hash(token: string): string | null;
}
export const ReceiptTokens = Context.Service<ReceiptTokens>(
  'wallpaperdb.user.erasure.ReceiptTokens'
);

export const receiptTokenLimit = 5;

export type ErasureOutcome =
  | { readonly _tag: 'Accepted'; readonly receiptToken: string }
  | ProfileRejection;

export interface Erasures {
  /** Every accepted request returns a new token for the same receipt, because the response to an
   * earlier one can be lost and its token cannot be read back. */
  request(principal: ProfilePrincipal): Effect.Effect<ErasureOutcome, ErasureFailure>;
  /** The identity provider reports a deletion that may have started there. */
  identityDeleted(profileId: string): Effect.Effect<void, ErasureFailure>;
  /** Null for unknown and expired tokens alike. */
  receipt(token: string): Effect.Effect<ErasureReceipt | null, ErasureFailure>;
  /** Deletes due identities. failed counts those left for a later retry. */
  deleteIdentities(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
  removeExpired(): Effect.Effect<void, ErasureFailure>;
}
export const Erasures = Context.Service<Erasures>('wallpaperdb.user.erasure.Erasures');

export interface ErasureDispatch {
  /** Sends due commands, and each again until it is confirmed. failed counts those that could not
   * be handed over. */
  sendDue(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
}
export const ErasureDispatch = Context.Service<ErasureDispatch>(
  'wallpaperdb.user.erasure.ErasureDispatch'
);

/** Answers to erasure commands. Repeated answers are ignored. */
export interface ErasureResults {
  confirmed(
    confirmation: ErasureConfirmation
  ): Effect.Effect<'applied' | 'ignored', ErasureFailure>;
  /** The owner answers a repeated command with its first answer, so a refused one needs a new
   * identity. */
  refused(commandId: string): Effect.Effect<'applied' | 'ignored', ErasureFailure>;
}
export const ErasureResults = Context.Service<ErasureResults>(
  'wallpaperdb.user.erasure.ErasureResults'
);
