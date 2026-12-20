import { Context, Data, Effect, Layer, Semaphore } from 'effect';
import { z } from 'zod';

/** Foreground work serves a waiting request, such as Source intake. Background work is
 * asynchronous follow-up, such as supplementary Inspection. */
export type NativeLane = 'foreground' | 'background';
export interface NativeLimits {
  readonly maxFiles: number;
  readonly maxBackgroundFiles: number;
  readonly maxPendingFiles?: number;
}
/** Raised when waiting native work has reached `maxPendingFiles`, so callers fail fast instead
 * of building an unbounded in-memory queue. */
export class NativeCapacityExceeded extends Data.TaggedError('NativeCapacityExceeded')<{
  readonly maxPendingFiles: number;
}> {}
/** One budget for the native image files of one Asset service process. Background work holds a
 * background slot and a shared slot, so foreground work keeps the remaining capacity;
 * configuring equal limits deliberately lets background work use every slot.
 * Interruption while waiting or running releases every slot it held after the wrapped
 * work's own finalizers, including child-process reaping, have completed. */
export interface NativeWorkPort {
  readonly run: <A, E, R>(
    lane: NativeLane,
    work: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E | NativeCapacityExceeded, R>;
}
export class NativeWork extends Context.Service<NativeWork, NativeWorkPort>()(
  'wallpaperdb.asset.native.NativeWork'
) {}
/** Initial per-process limits selected by #259; `maxPendingFiles` bounds in-memory waiters to
 * 16 files (~16-32 s of queued foreground work beside background materialization) before
 * fast-failing excess load. Measured per-file budgets live with each path. */
export const initialNativeLimits: Required<NativeLimits> = {
  maxFiles: 2,
  maxBackgroundFiles: 1,
  maxPendingFiles: 16,
};

/** The single owner of valid native limits, shared by deployment configuration. */
export const nativeLimitsSchema = z
  .object({
    maxFiles: z.number().int().min(1).max(64),
    maxBackgroundFiles: z.number().int().min(1).max(64),
    maxPendingFiles: z.number().int().min(1).max(1024).default(initialNativeLimits.maxPendingFiles),
  })
  .strict()
  .refine((limits) => limits.maxBackgroundFiles <= limits.maxFiles, {
    message: 'Background native files cannot exceed the total native file limit',
  });

export function nativeWorkLayer(configured: NativeLimits = initialNativeLimits) {
  const limits = nativeLimitsSchema.parse(configured);
  return Layer.effect(
    NativeWork,
    Effect.gen(function* () {
      const files = yield* Semaphore.make(limits.maxFiles);
      const background = yield* Semaphore.make(limits.maxBackgroundFiles);
      let activeFiles = 0;
      let activeBackground = 0;
      let pendingFiles = 0;
      let pendingBackground = 0;
      return NativeWork.of({
        run: <A, E, R>(lane: NativeLane, work: Effect.Effect<A, E, R>) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.suspend((): Effect.Effect<A, E | NativeCapacityExceeded, R> => {
              const freeNow =
                activeFiles + pendingFiles < limits.maxFiles &&
                (lane === 'foreground' ||
                  activeBackground + pendingBackground < limits.maxBackgroundFiles);
              if (!freeNow && pendingFiles + pendingBackground >= limits.maxPendingFiles)
                return Effect.fail(
                  new NativeCapacityExceeded({ maxPendingFiles: limits.maxPendingFiles })
                );
              let state: 'none' | 'background' | 'files' =
                lane === 'background' ? 'background' : 'files';
              if (state === 'background') pendingBackground++;
              else pendingFiles++;
              const leavePending = () => {
                if (state === 'background') pendingBackground--;
                else if (state === 'files') pendingFiles--;
                state = 'none';
              };
              const moveToFilesQueue = () => {
                if (state !== 'background') return;
                pendingBackground--;
                pendingFiles++;
                state = 'files';
              };
              const body = Effect.acquireUseRelease(
                Effect.sync(() => {
                  leavePending();
                  activeFiles++;
                  if (lane === 'background') activeBackground++;
                }),
                () => restore(work),
                () =>
                  Effect.sync(() => {
                    activeFiles--;
                    if (lane === 'background') activeBackground--;
                  })
              );
              const guarded =
                lane === 'foreground'
                  ? files.withPermits(1)(body)
                  : background.withPermits(1)(
                      Effect.sync(moveToFilesQueue).pipe(Effect.andThen(files.withPermits(1)(body)))
                    );
              return restore(guarded).pipe(Effect.onExit(() => Effect.sync(leavePending)));
            })
          ),
      });
    })
  );
}

class ProcessNativeLimiterError extends Data.TaggedError('ProcessNativeLimiterError')<{
  readonly message: string;
}> {}

let processLimiterLive = false;
/** The Asset service process's one limiter. Every Asset-owned native path in the process must use
 * this instance: building a second one while it is live fails, so a composition cannot split the
 * budget without notice. The limits are per process; separate processes, such as replicas, each
 * admit their own `maxFiles`, and the deployment's total is their sum. */
export function processNativeWorkLayer(configured: NativeLimits = initialNativeLimits) {
  const claim = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.suspend(() => {
        if (processLimiterLive)
          return Effect.die(
            new ProcessNativeLimiterError({ message: 'This process already has a native limiter' })
          );
        processLimiterLive = true;
        return Effect.logInfo('Native file limits apply to this Asset service process', configured);
      }),
      () =>
        Effect.sync(() => {
          processLimiterLive = false;
        })
    )
  );
  return nativeWorkLayer(configured).pipe(Layer.provide(claim));
}
