import { Context, Data, type Effect } from 'effect';
import type { CommandContext } from '../lifecycle/index.js';
import type { RenditionRequest } from '../sources/index.js';

export class MaterializationFailure extends Data.TaggedError('MaterializationFailure')<{
  readonly operation: string;
  readonly cause: unknown;
  /** Set when the work stopped because the process is shutting down, not because it failed. */
  readonly bound?: 'shutdown';
}> {}

/** One configured target: its canonical request identity and the normalized request. */
export interface MaterializationTarget {
  readonly identity: string;
  readonly request: RenditionRequest;
}
/** The activated materialization configuration: its revision and targets per Asset type. */
export interface MaterializationConfiguration {
  readonly revision: string;
  readonly targets: Readonly<Record<string, readonly MaterializationTarget[]>>;
}

/** Why no Source can supply a target for this Asset without cropping, padding, stretching or
 * enlarging, or why the selected Source cannot be processed at all. */
export type InapplicableReason =
  | 'no-full-frame-source'
  | 'no-qualified-path'
  | 'source-uninspectable'
  | 'inspection-failed'
  | 'source-withdrawn'
  /** A GIF would threshold the Source's fractional alpha. */
  | 'gif-fractional-alpha'
  /** A GIF would narrow Source samples wider than 8 bits. */
  | 'gif-precision';
/** Why an applicable target is outside what this service may store yet. */
export type UnqualifiedReason =
  | 'hdr'
  | 'motion'
  | 'depth'
  /** Reported by earlier revisions for AVIF and GIF targets, before sdr-hq-2. */
  | 'encoding';
export type MaterializationFailureReason =
  | 'output-limit-exceeded'
  | 'output-mismatch'
  | 'identity-conflict'
  | 'processing';
/** The reported outcome of one target. `source` is an exact no-op: the Source bytes already
 * are the target, so no file or identity is created. */
export type TargetOutcome =
  | { readonly kind: 'materialized'; readonly sourceId: string; readonly materializedId: string }
  | { readonly kind: 'source'; readonly sourceId: string }
  | { readonly kind: 'inapplicable'; readonly reason: InapplicableReason }
  | { readonly kind: 'unqualified'; readonly reason: UnqualifiedReason }
  | { readonly kind: 'failed'; readonly reason: MaterializationFailureReason };
export interface TargetReport {
  readonly target: string;
  readonly outcome: TargetOutcome;
}

/** A leased reconciliation of one Asset's targets. */
export interface MaterializationWork {
  readonly assetId: string;
  readonly applicationId: string;
  readonly leaseId: string;
  readonly attempts: number;
  readonly generation: number;
  readonly context?: CommandContext;
}
/** Output whose bytes may exist before its record. */
export interface PendingWrite {
  readonly sourceId: string;
  readonly materializedId: string;
}
/** What one run established: every target's outcome, and the pending writes it settled by
 * recording them or fencing their bytes. `unfinished` asks for another run
 * because bounded retirement left obsolete outputs behind. */
export interface Settlement {
  readonly reports: readonly TargetReport[];
  readonly settled: readonly string[];
  readonly unfinished?: boolean;
}
export interface MaterializationAlert {
  readonly assetId: string;
  readonly applicationId: string;
  readonly notificationId: string;
  readonly context?: CommandContext;
}

/** Source acceptance, withdrawal, a Default change and useful inspection schedule reconciliation
 * atomically with the change. A configuration change alone schedules nothing. Claims are bounded and
 * leased, recover after restart, and are made only while the active configuration has the
 * caller's materialization revision. Every write compares the exact lease. A settlement replaces
 * the Asset's reported outcomes and forgets its settled writes. A schedule made during a run
 * leaves the work pending again. Exhausted or persistently failed work quarantines until
 * deliberate recovery. */
export interface MaterializationStorePort {
  /** Leases up to `limit` ready Assets (a positive integer). */
  readonly claim: (
    revision: string,
    limit: number
  ) => Effect.Effect<readonly MaterializationWork[], MaterializationFailure>;
  /** Extends the lease to cover one more bounded processing step. */
  readonly renew: (work: MaterializationWork) => Effect.Effect<void, MaterializationFailure>;
  readonly pendingWrites: (
    work: MaterializationWork
  ) => Effect.Effect<readonly PendingWrite[], MaterializationFailure>;
  /** Records that output bytes may be written before their record. */
  readonly writing: (
    work: MaterializationWork,
    write: PendingWrite
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Withdraws the Asset's recorded outputs with these identities from eligibility, unless the
   * Asset was scheduled again during this run or another revision is active. Each retired
   * output stays a pending write, so a later record settles it and Source cleanup fences its
   * bytes. Returns the retired writes. */
  readonly retire: (
    work: MaterializationWork,
    revision: string,
    materializedIds: readonly string[]
  ) => Effect.Effect<readonly PendingWrite[], MaterializationFailure>;
  /** Settles the run. Any failed target quarantines the work; an unfinished run is pending
   * again with fresh attempts. */
  readonly finished: (
    work: MaterializationWork,
    revision: string,
    settlement: Settlement
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Records a technical failure, with the run's settlement when it got that far. The work
   * retries after an exponential backoff capped at 30 seconds, and quarantines once its
   * attempts are spent. */
  readonly failed: (
    work: MaterializationWork,
    revision: string,
    settlement?: Settlement
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Waits for Source facts without spending an attempt. */
  readonly deferred: (
    work: MaterializationWork,
    retryAt: number
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Unnotified quarantines for the given applications, oldest first. `unroutable` counts
   * unnotified quarantines whose application is not among them. */
  readonly pendingAlerts: (
    applicationIds: readonly string[]
  ) => Effect.Effect<
    { readonly alerts: readonly MaterializationAlert[]; readonly unroutable: number },
    MaterializationFailure
  >;
  readonly alerted: (alert: MaterializationAlert) => Effect.Effect<void, MaterializationFailure>;
  /** After an activation changed delivery support, advances the delivery revision of up to
   * `limit` more live Assets that accepted a Source, in Asset order. Returns how many. */
  readonly announce: (limit: number) => Effect.Effect<number, MaterializationFailure>;
  /** The latest settled outcome of each target of the Asset, ordered by target. */
  readonly outcomes: (
    assetId: string
  ) => Effect.Effect<readonly TargetReport[], MaterializationFailure>;
}
export class MaterializationStore extends Context.Service<
  MaterializationStore,
  MaterializationStorePort
>()('wallpaperdb.asset.materialization.MaterializationStore') {}

export interface MaterializationPort {
  /** The latest reported outcome of each configured target of the Asset. */
  readonly report: (
    assetId: string
  ) => Effect.Effect<readonly TargetReport[], MaterializationFailure>;
  /** Announces changed delivery support to at most `limit` more Assets; returns how many. A
   * configuration change starts no generation. */
  readonly announce: (limit: number) => Effect.Effect<number, MaterializationFailure>;
  /** Reconciles at most `limit` claimed Assets. Technical failures stay durably retryable. */
  readonly run: (
    limit: number
  ) => Effect.Effect<
    { readonly completed: number; readonly failed: number },
    MaterializationFailure
  >;
}
export class Materialization extends Context.Service<Materialization, MaterializationPort>()(
  'wallpaperdb.asset.materialization.Materialization'
) {}
