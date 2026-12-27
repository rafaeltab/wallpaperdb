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
  /** Set once the identity is gone, Wallpaper and Asset confirmed every command, and the closing
   * ledger entry is stored. */
  readonly completedAt: Date | null;
}

/** All that the ledger knows about an erasure. */
export interface LedgerEntry {
  readonly profileId: string;
  readonly startedAt: Date;
}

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

/** Keeps each entry for 21 days, apart from the databases that a restore replaces. */
export interface ErasureLedger {
  /** Success means that the entry is stored for good. */
  record(entry: LedgerEntry): Effect.Effect<void, ErasureFailure>;
}
export const ErasureLedger = Context.Service<ErasureLedger>(
  'wallpaperdb.user.erasure.ErasureLedger'
);

export interface ErasureLedgerHistory {
  /** Every entry stored before the call that has not expired, oldest first. Fails when an entry could
   * be missing. */
  read(): Effect.Effect<
    { readonly createdAt: Date; readonly entries: readonly LedgerEntry[] },
    ErasureFailure
  >;
}
export const ErasureLedgerHistory = Context.Service<ErasureLedgerHistory>(
  'wallpaperdb.user.erasure.ErasureLedgerHistory'
);

export const receiptTokenLimit = 5;

export type ErasureOutcome =
  | { readonly _tag: 'Accepted'; readonly receiptToken: string }
  | ProfileRejection;

export type ReplayOutcome =
  /** The ledger cannot prove that it knows every erasure since the restored moment. */
  | {
      readonly _tag: 'Refused';
      readonly reason: 'restored-to-future' | 'restored-too-far-back' | 'ledger-too-new';
    }
  /** Wallpaper or Asset has not confirmed everything in time. Running the replay again is safe. */
  | { readonly _tag: 'Unfinished'; readonly erasures: number; readonly openCommands: number }
  | { readonly _tag: 'Replayed'; readonly erasures: number };

export interface Erasures {
  /** Every accepted request returns a new token for the same receipt, because the response to an
   * earlier one can be lost and its token cannot be read back. */
  request(principal: ProfilePrincipal): Effect.Effect<ErasureOutcome, ErasureFailure>;
  /** The identity provider reports a deletion that may have started there. */
  identityDeleted(profileId: string): Effect.Effect<void, ErasureFailure>;
  /** Null for unknown and expired tokens alike. */
  receipt(token: string): Effect.Effect<ErasureReceipt | null, ErasureFailure>;
  /** Stores due ledger entries. Stops at the first failure, because the others would fail too. */
  recordDue(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
  /** Deletes due identities. failed counts those left for a later retry. */
  deleteIdentities(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
  /** Sends due commands, and each again until it is confirmed. failed counts those that could not
   * be handed over. */
  sendDue(
    isStopping?: () => boolean
  ): Effect.Effect<{ completed: number; failed: number }, ErasureFailure>;
  /** Answers to erasure commands. Repeated answers are ignored. */
  confirmed(
    confirmation: ErasureConfirmation
  ): Effect.Effect<'applied' | 'ignored', ErasureFailure>;
  /** The owner answers a repeated command with its first answer, so a refused one needs a new
   * identity. */
  refused(commandId: string): Effect.Effect<'applied' | 'ignored', ErasureFailure>;
  removeExpired(): Effect.Effect<void, ErasureFailure>;
  /** Repeats every erasure in the ledger after a restore, and waits until Wallpaper and Asset have
   * confirmed. restoredTo is the oldest moment that anything was restored to. The identity
   * deletion is repeated too, but not awaited. */
  replay(restoredTo: Date): Effect.Effect<ReplayOutcome, ErasureFailure>;
}
export const Erasures = Context.Service<Erasures>('wallpaperdb.user.erasure.Erasures');
