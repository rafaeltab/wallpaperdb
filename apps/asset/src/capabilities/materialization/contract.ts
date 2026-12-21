import { Context, Data, type Effect } from 'effect';
import type { CommandContext } from '../lifecycle/index.js';
import type { RenditionRequest } from '../sources/index.js';

export class MaterializationFailure extends Data.TaggedError('MaterializationFailure')<{
  readonly operation: string;
  readonly cause: unknown;
  /** Set when the work stopped because the process is shutting down, not because it failed. */
  readonly bound?: 'shutdown';
}> {}

export interface MaterializationTarget {
  readonly identity: string;
  readonly request: RenditionRequest;
}
export interface MaterializationConfiguration {
  readonly revision: string;
  readonly targets: Readonly<Record<string, readonly MaterializationTarget[]>>;
}

export type InapplicableReason =
  | 'no-full-frame-source'
  | 'no-qualified-path'
  | 'source-uninspectable'
  | 'inspection-failed'
  | 'source-withdrawn'
  | 'gif-fractional-alpha'
  | 'gif-precision';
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

export interface MaterializationWork {
  readonly assetId: string;
  readonly applicationId: string;
  readonly leaseId: string;
  readonly attempts: number;
  readonly generation: number;
  readonly context?: CommandContext;
}
export interface PendingWrite {
  readonly sourceId: string;
  readonly materializedId: string;
}
export interface Settlement {
  readonly reports: readonly TargetReport[];
  readonly settled: readonly string[];
  /** True when bounded retirement left obsolete outputs for another pass. */
  readonly unfinished?: boolean;
}
export interface MaterializationAlert {
  readonly assetId: string;
  readonly applicationId: string;
  readonly notificationId: string;
  readonly attempts?: number;
  readonly context?: CommandContext;
}

export interface MaterializationStorePort {
  readonly claim: (
    revision: string,
    limit: number
  ) => Effect.Effect<readonly MaterializationWork[], MaterializationFailure>;
  readonly renew: (work: MaterializationWork) => Effect.Effect<void, MaterializationFailure>;
  readonly pendingWrites: (
    work: MaterializationWork
  ) => Effect.Effect<readonly PendingWrite[], MaterializationFailure>;
  readonly writing: (
    work: MaterializationWork,
    write: PendingWrite
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Retired outputs stay pending writes so Source cleanup fences their bytes. */
  readonly retire: (
    work: MaterializationWork,
    revision: string,
    materializedIds: readonly string[]
  ) => Effect.Effect<readonly PendingWrite[], MaterializationFailure>;
  readonly finished: (
    work: MaterializationWork,
    revision: string,
    settlement: Settlement
  ) => Effect.Effect<void, MaterializationFailure>;
  readonly failed: (
    work: MaterializationWork,
    revision: string,
    settlement?: Settlement
  ) => Effect.Effect<void, MaterializationFailure>;
  /** Defers reconciliation while Source facts are pending without spending an attempt. */
  readonly deferred: (
    work: MaterializationWork,
    retryAt: number
  ) => Effect.Effect<void, MaterializationFailure>;
  readonly pendingAlerts: (
    applicationIds: readonly string[]
  ) => Effect.Effect<
    { readonly alerts: readonly MaterializationAlert[]; readonly unroutable: number },
    MaterializationFailure
  >;
  readonly alerted: (alert: MaterializationAlert) => Effect.Effect<void, MaterializationFailure>;
  readonly announce: (limit: number) => Effect.Effect<number, MaterializationFailure>;
  readonly outcomes: (
    assetId: string
  ) => Effect.Effect<readonly TargetReport[], MaterializationFailure>;
}
export class MaterializationStore extends Context.Service<
  MaterializationStore,
  MaterializationStorePort
>()('wallpaperdb.asset.materialization.MaterializationStore') {}

export interface MaterializationPort {
  readonly report: (
    assetId: string
  ) => Effect.Effect<readonly TargetReport[], MaterializationFailure>;
  readonly announce: (limit: number) => Effect.Effect<number, MaterializationFailure>;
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
