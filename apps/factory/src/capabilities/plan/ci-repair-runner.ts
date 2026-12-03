import { Effect, Layer } from 'effect';
import { trustedAuthor } from '../job/index.js';
import { RebaseSource } from '../rebase/index.js';
import {
  CiRepair,
  CiRepairChecks,
  CiRepairWorker,
  observedRepairFailure,
  workerVerifiedCi,
} from './contract.js';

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
        const failure = observedRepairFailure(observed);
        const head =
          observed.kind === 'passing' || observed.kind === 'failed' ? observed.head : failure?.head;
        if (!head || head === comparison.head) return observed;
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
            const evidence = observedRepairFailure(current);
            const live = current.kind === 'superseded' ? current.live : comparison;
            const retained =
              evidence && live
                ? yield* retainFailures(
                    { ...comparison, ...live, ...evidence },
                    workerVerifiedCi(current)
                  )
                : false;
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
          return yield* worker.run(repair, comparison, {
            allowLaunch: resolved?.allowLaunch ?? false,
            trustedHead: resolved?.trustedHead ?? false,
            failingChecks: resolved?.failingChecks ?? [],
            authorizeLaunch,
          });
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
