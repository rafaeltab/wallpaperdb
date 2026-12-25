import { Context, Data, type Effect } from 'effect';

export class ReconciliationFailure extends Data.TaggedError('ReconciliationFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}

/** The identities in a file's key, which are all it says about itself. */
export type FileIdentity =
  | { readonly kind: 'candidate'; readonly candidateId: string }
  | { readonly kind: 'source'; readonly assetId: string; readonly sourceId: string }
  | { readonly kind: 'materialized'; readonly assetId: string; readonly materializedId: string };

export interface StoredFile {
  readonly key: string;
  /** Null when the key belongs to no layout that Asset writes. */
  readonly identity: FileIdentity | null;
}

/** What the database says about a file. */
export interface FileRecord {
  readonly asset: 'missing' | 'live' | 'deleted';
  /** The Asset uses the file now, or still expects it to be written. */
  readonly inUse: boolean;
  /** Open cleanup still has the file to reclaim, now or once its evidence period ends. */
  readonly cleanup: 'none' | 'open' | 'completed';
}

export type FileDecision =
  | 'in-use'
  | 'waiting'
  /** The Asset or the cleanup says that these bytes are gone for good. */
  | 'reclaim'
  /** No Asset. The file can be newer than the restored database. */
  | 'unowned'
  /** A live Asset that doesn't know this file. */
  | 'unrecorded';

export type FileOutcome =
  | Exclude<FileDecision, 'reclaim'>
  /** Its cleanup is due again. */
  | 'queued'
  /** No finished cleanup names the file, so the caller has to fence it. */
  | 'unfenced';

export class StoredFiles extends Context.Service<
  StoredFiles,
  {
    /** One page of the files that still have bytes, so never a reclamation fence. */
    readonly list: (
      after: string | null
    ) => Effect.Effect<
      { readonly files: readonly StoredFile[]; readonly next: string | null },
      ReconciliationFailure
    >;
    readonly identify: (key: string) => StoredFile;
  }
>()('wallpaperdb.asset.reconciliation.StoredFiles') {}

export class ReconciliationStore extends Context.Service<
  ReconciliationStore,
  {
    /** Decides about each file and makes its cleanup due again where needed, in one transaction that
     * holds every Asset concerned. The outcomes have the order of the files. */
    readonly settle: (
      files: readonly FileIdentity[]
    ) => Effect.Effect<readonly FileOutcome[], ReconciliationFailure>;
    /** Which of these Assets exist and aren't deleted. */
    readonly live: (
      assetIds: readonly string[]
    ) => Effect.Effect<ReadonlySet<string>, ReconciliationFailure>;
    /** Counts the cleanup that is due now and that waits for an operator. */
    readonly outstanding: () => Effect.Effect<
      { readonly due: number; readonly quarantined: number },
      ReconciliationFailure
    >;
  }
>()('wallpaperdb.asset.reconciliation.ReconciliationStore') {}

export type ReconciliationOutcome =
  /** Running it again is safe. Quarantined cleanup needs its own recovery first. */
  | { readonly _tag: 'Unfinished'; readonly due: number; readonly quarantined: number }
  | {
      readonly _tag: 'Reconciled';
      readonly reclaimed: number;
      /** Files that open cleanup reclaims later, such as those in their evidence period. */
      readonly waiting: number;
      /** Keys of files without an Asset. Only purgeUnowned removes them. */
      readonly unowned: readonly string[];
      /** Keys of files that a live Asset doesn't know. Nothing removes them. */
      readonly unrecorded: readonly string[];
    };

export class Reconciliation extends Context.Service<
  Reconciliation,
  {
    /** Makes the stored files agree with a restored database: finishes all due cleanup, then
     * reclaims every file that came back although its deletion was finished. */
    readonly run: () => Effect.Effect<ReconciliationOutcome, ReconciliationFailure>;
    /** Which of these Assets are deleted or unknown here. Another service that restored its own
     * database holds data of them that must go. */
    readonly ended: (
      assetIds: readonly string[]
    ) => Effect.Effect<readonly string[], ReconciliationFailure>;
    /** Reclaims files from an earlier report. Skips each one that has an owner by now. */
    readonly purgeUnowned: (
      keys: readonly string[]
    ) => Effect.Effect<
      { readonly purged: number; readonly skipped: number },
      ReconciliationFailure
    >;
  }
>()('wallpaperdb.asset.reconciliation.Reconciliation') {}
