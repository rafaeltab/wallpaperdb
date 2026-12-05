import { Effect, Layer } from 'effect';
import { trustedAuthor } from '../job/index.js';
import { RebaseSource, type PublishedRebase } from '../rebase/index.js';
import {
  CiRepair,
  CiRepairChecks,
  CiRepairWorker,
  observedRepairFailure,
  type RepairObservation,
} from './contract.js';

function changedRepairHead(observed: RepairObservation, comparison: PublishedRebase) {
  const failure = observedRepairFailure(observed);
  const head =
    observed.kind === 'passing' || observed.kind === 'failed' ? observed.head : failure?.head;
  if (!head || head === comparison.head) return undefined;
  return { head, failure };
}

function repairMayRequestLaunch(
  allowLaunch: boolean,
  failed: Extract<RepairObservation, { kind: 'failed' }> | undefined,
  comparison: PublishedRebase,
  retained: readonly string[]
) {
  return allowLaunch && failed?.head === comparison.head && retained.length > 0;
}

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
        if (observed.kind === 'closed' || observed.kind === 'superseded') return observed;
        const advanced = changedRepairHead(observed, comparison);
        if (!advanced) return observed;
        const { head, failure } = advanced;
        if (repair) {
          const ownership = yield* worker.ownsHead(repair, comparison, head);
          if (ownership === 'verified') return { ...observed, workerVerified: true } as const;
          if (ownership === 'pending') return { kind: 'pending', rawFailure: failure } as const;
        }
        const { branch, target } = comparison;
        return { kind: 'superseded', live: { branch, target, head }, rawFailure: failure } as const;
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
            const retained = observedRepairFailure(current) ? yield* retainFailures(current) : [];
            const authorized =
              repairMayRequestLaunch(allowLaunch, failed, comparison, retained) &&
              (yield* authorizeLaunch(retained));
            return {
              allowLaunch: authorized,
              trustedHead: failed?.author !== undefined && trustedAuthor(failed.author),
              failingChecks: authorized ? retained : (failed?.checks ?? []),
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
          return yield* worker.run(repair, comparison, {
            allowLaunch: resolved?.allowLaunch ?? false,
            trustedHead: resolved?.trustedHead ?? false,
            failingChecks: resolved?.failingChecks ?? [],
            authorizeLaunch,
          });
        }),
      finishedWorkerChecks: (repair, comparison) =>
        worker
          .run(repair, comparison, {
            allowLaunch: false,
            trustedHead: false,
            failingChecks: [],
            authorizeLaunch: () => Effect.succeed(false),
          })
          .pipe(
            Effect.map((result) =>
              result === 'pending' ? undefined : result === 'parked' ? [] : result.attemptedChecks
            )
          ),
      release: worker.release,
    } satisfies CiRepair;
  })
);
