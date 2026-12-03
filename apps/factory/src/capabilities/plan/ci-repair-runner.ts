import { Effect, Layer } from 'effect';
import { trustedAuthor } from '../job/index.js';
import { RebaseSource } from '../rebase/index.js';
import { CiRepair, CiRepairChecks, CiRepairWorker } from './contract.js';

export const CiRepairLive = Layer.effect(
  CiRepair,
  Effect.gen(function* () {
    const checks = yield* CiRepairChecks;
    const worker = yield* CiRepairWorker;
    const source = yield* RebaseSource;
    const observe: CiRepair['observe'] = (comparison, repair, verifyKnownHeadPass) =>
      Effect.gen(function* () {
        const observed = yield* checks.observe(
          comparison,
          repair !== undefined || verifyKnownHeadPass === true
        );
        if (
          (observed.kind !== 'passing' && observed.kind !== 'failed') ||
          observed.head === comparison.head
        )
          return observed;
        if (!repair) return { kind: 'superseded' } as const;
        const ownership = yield* worker.ownsHead(repair, comparison, observed.head);
        if (ownership === 'verified') return observed;
        return { kind: ownership === 'foreign' ? 'superseded' : 'pending' } as const;
      });
    return {
      observe,
      run: (repair, comparison, { allowLaunch, retainFailures, authorizeLaunch }) =>
        Effect.gen(function* () {
          const preflight = Effect.gen(function* () {
            // Prepare the local object before the final head and policy observation.
            if (allowLaunch) yield* source.boundary(comparison.head, [comparison.head]);
            const current = yield* observe(comparison, repair);
            const failed = current.kind === 'failed' ? current : undefined;
            const retained = failed ? yield* retainFailures(failed.head, failed.checks) : false;
            return {
              allowLaunch:
                allowLaunch &&
                failed?.head === comparison.head &&
                retained &&
                (yield* authorizeLaunch()),
              trustedHead: failed?.author !== undefined && trustedAuthor(failed.author),
              failingChecks: failed?.checks ?? [],
            };
          });
          const resolved = yield* preflight.pipe(
            Effect.catch((error) =>
              Effect.logWarning('Repair preflight unavailable', {
                actionId: repair.id,
                operation: error.operation,
              }).pipe(Effect.as(undefined))
            )
          );
          // Reconcile any earlier claim even when this invocation cannot launch.
          const outcome = yield* worker.run(repair, comparison, {
            allowLaunch: resolved?.allowLaunch ?? false,
            trustedHead: resolved?.trustedHead ?? false,
            failingChecks: resolved?.failingChecks ?? [],
            authorizeLaunch,
          });
          if (typeof outcome === 'string') return outcome;

          // The worker may have pushed after preflight and stopped before the worker read.
          const final = yield* observe(comparison, repair).pipe(
            Effect.catch((error) =>
              Effect.logWarning('Stopped repair needs another CI observation', {
                id: repair.id,
                operation: error.operation,
              }).pipe(Effect.as(undefined))
            )
          );
          if (final?.kind === 'passing') return final;
          if (final?.kind !== 'failed') return 'parked';
          yield* retainFailures(final.head, final.checks);
          return outcome;
        }),
      canReleaseWorker: (repair, comparison) =>
        worker
          .run(repair, comparison, {
            allowLaunch: false,
            trustedHead: false,
            failingChecks: [],
            authorizeLaunch: () => Effect.succeed(false),
          })
          .pipe(Effect.map((result) => result !== 'pending')),
      release: worker.release,
    } satisfies CiRepair;
  })
);
