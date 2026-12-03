import { Context, Effect, Layer } from 'effect';
import { trustedAuthor, type Unavailable } from '../job/index.js';
import { RebaseSource, type PublishedRebase } from '../rebase/index.js';
import type { CiRepairAction } from './action-contract.js';

type RepairObservation =
  | { readonly kind: 'pending' | 'superseded' | 'closed' }
  | { readonly kind: 'passing'; readonly head: string }
  | {
      readonly kind: 'failed';
      readonly head: string;
      readonly checks: readonly string[];
      readonly author?: string;
    };

export interface CiRepairChecks {
  /** Observe current applicable CI, verifying publication and ancestry on the pinned comparison. */
  observe(
    comparison: PublishedRebase,
    repairing: boolean
  ): Effect.Effect<RepairObservation, Unavailable>;
}
export const CiRepairChecks = Context.Service<CiRepairChecks>('wallpaperdb.factory.CiRepairChecks');

export interface CiRepairWorker {
  /** Start or reconcile the durable isolated worker for this action. */
  run(
    action: CiRepairAction,
    comparison: PublishedRebase,
    options: {
      readonly allowLaunch: boolean;
      readonly trustedHead: boolean;
      readonly failingChecks: readonly string[];
    }
  ): Effect.Effect<'pending' | 'stopped' | 'parked', Unavailable>;
  /** Bind a changed publication to the scoped worker's durable claim and local branch. */
  ownsHead(
    action: CiRepairAction,
    comparison: PublishedRebase,
    head: string
  ): Effect.Effect<'verified' | 'pending' | 'foreign', Unavailable>;
  release(action: CiRepairAction, comparison: PublishedRebase): Effect.Effect<void>;
}
export const CiRepairWorker = Context.Service<CiRepairWorker>('wallpaperdb.factory.CiRepairWorker');

export interface RepairDispatchOptions {
  readonly allowLaunch: boolean;
  readonly retainFailures: (checks: readonly string[]) => Effect.Effect<void, Unavailable>;
}

export interface CiRepair {
  observe(
    comparison: PublishedRebase,
    repair?: CiRepairAction
  ): Effect.Effect<RepairObservation, Unavailable>;
  /** Start or reconcile an isolated worker for this exact action. */
  run(
    action: CiRepairAction,
    comparison: PublishedRebase,
    options: RepairDispatchOptions
  ): Effect.Effect<'pending' | 'stopped' | 'parked', Unavailable>;
  release?(action: CiRepairAction, comparison: PublishedRebase): Effect.Effect<void>;
}
export const CiRepair = Context.Service<CiRepair>('wallpaperdb.factory.CiRepair');

export const CiRepairLive = Layer.effect(
  CiRepair,
  Effect.gen(function* () {
    const checks = yield* CiRepairChecks;
    const worker = yield* CiRepairWorker;
    const source = yield* RebaseSource;
    return {
      observe: (comparison, repair) =>
        Effect.gen(function* () {
          const observed = yield* checks.observe(comparison, repair !== undefined);
          if (
            (observed.kind !== 'passing' && observed.kind !== 'failed') ||
            observed.head === comparison.head
          )
            return observed;
          if (!repair) return { kind: 'superseded' } as const;
          const ownership = yield* worker.ownsHead(repair, comparison, observed.head);
          if (ownership === 'verified') return observed;
          return { kind: ownership === 'foreign' ? 'superseded' : 'pending' } as const;
        }),
      run: (repair, comparison, { allowLaunch, retainFailures }) =>
        Effect.gen(function* () {
          // Prepare the local object before the final head and policy observation.
          if (allowLaunch) yield* source.boundary(comparison.head, [comparison.head]);
          const current = yield* checks.observe(comparison, true);
          const failed = current.kind === 'failed' ? current : undefined;
          const pinnedFailure = failed?.head === comparison.head;
          if (pinnedFailure) yield* retainFailures(failed.checks);
          return yield* worker.run(repair, comparison, {
            allowLaunch: allowLaunch && pinnedFailure,
            trustedHead: failed?.author !== undefined && trustedAuthor(failed.author),
            failingChecks: failed?.checks ?? [],
          });
        }),
      release: worker.release,
    } satisfies CiRepair;
  })
);
