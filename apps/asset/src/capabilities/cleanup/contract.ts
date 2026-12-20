import { Context, Data, type Effect } from 'effect';
import type { CommandContext } from '../lifecycle/index.js';

export class CleanupFailure extends Data.TaggedError('CleanupFailure')<{
  readonly operation: string;
  readonly cause: unknown;
}> {}
export type CleanupTarget =
  | { readonly kind: 'candidate'; readonly candidateId: string }
  | { readonly kind: 'source'; readonly assetId: string; readonly sourceId: string };
export interface CleanupWork {
  readonly id: string;
  readonly assetId: string;
  readonly context?: CommandContext;
  readonly leaseId: string;
  readonly attempts: number;
  readonly target: CleanupTarget;
}
/** Claim atomically rechecks recorded expiry, current membership and read
 * protection under the Asset serialization boundary. Claims are bounded and
 * recover after restart; exhausted claims quarantine until deliberate recovery.
 * Completion/failure compare the exact claim lease, never a newer worker's lease.
 * A claimed Source's Materialized renditions are listed and forgotten in bounded
 * pages under that lease; forgetting renews it and never removes a rendition of
 * an active Source. A stale lease fails both operations. */
export class CleanupStore extends Context.Service<
  CleanupStore,
  {
    readonly claim: (limit: number) => Effect.Effect<readonly CleanupWork[], CleanupFailure>;
    readonly completed: (work: CleanupWork) => Effect.Effect<void, CleanupFailure>;
    readonly materialized: (
      work: CleanupWork,
      limit: number
    ) => Effect.Effect<readonly string[], CleanupFailure>;
    readonly forgetMaterialized: (
      work: CleanupWork,
      materializedIds: readonly string[]
    ) => Effect.Effect<void, CleanupFailure>;
    readonly failed: (work: CleanupWork) => Effect.Effect<void, CleanupFailure>;
    readonly pendingAlerts: () => Effect.Effect<
      readonly {
        readonly id: string;
        readonly applicationId: string;
        readonly notificationId: string;
        readonly assetId: string;
        readonly target: CleanupTarget;
        readonly attempts: number;
        readonly context?: CommandContext;
      }[],
      CleanupFailure
    >;
    readonly alerted: (id: string, notificationId: string) => Effect.Effect<void, CleanupFailure>;
    readonly recover: (id: string) => Effect.Effect<boolean, CleanupFailure>;
  }
>()('wallpaperdb.asset.cleanup.CleanupStore') {}
export class Cleanup extends Context.Service<
  Cleanup,
  {
    readonly run: (
      limit: number
    ) => Effect.Effect<{ readonly completed: number; readonly failed: number }, CleanupFailure>;
  }
>()('wallpaperdb.asset.cleanup.Cleanup') {}
/** Replaces only the exact reserved identities with compact, empty reclamation
 * fences. Replay and a lost success are safe. Conditional immutable writers cannot
 * restore bytes after reclamation, including a write arriving after this step. */
export class CleanupBytes extends Context.Service<
  CleanupBytes,
  {
    readonly reclaim: (
      target: CleanupTarget,
      work?: CleanupWork
    ) => Effect.Effect<void, CleanupFailure>;
    readonly reclaimMaterialized: (
      assetId: string,
      materializedIds: readonly string[],
      work?: CleanupWork
    ) => Effect.Effect<void, CleanupFailure>;
  }
>()('wallpaperdb.asset.cleanup.CleanupBytes') {}
