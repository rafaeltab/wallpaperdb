import { Context, Effect, Layer, Semaphore } from 'effect';

/** Foreground work serves a waiting request, such as Source intake. Background work is
 * asynchronous follow-up, such as supplementary Inspection. */
export type NativeLane = 'foreground' | 'background';
export interface NativeLimits {
  readonly maxFiles: number;
  readonly maxBackgroundFiles: number;
}
/** One deployment-wide budget for native image files. Background work holds a
 * background slot and a shared slot, so foreground work keeps the remaining capacity.
 * Interruption while waiting or running releases every slot it held after the wrapped
 * work's own finalizers, including child-process reaping, have completed. */
export interface NativeWorkPort {
  readonly run: <A, E, R>(lane: NativeLane, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}
export class NativeWork extends Context.Service<NativeWork, NativeWorkPort>()(
  'asset/native/Work'
) {}
/** Initial deployment limits selected by #259; measured per-file budgets live with each path. */
export const initialNativeLimits: NativeLimits = { maxFiles: 2, maxBackgroundFiles: 1 };

export function nativeWorkLayer(limits: NativeLimits = initialNativeLimits) {
  if (
    !Number.isSafeInteger(limits.maxFiles) ||
    !Number.isSafeInteger(limits.maxBackgroundFiles) ||
    limits.maxFiles < 1 ||
    limits.maxBackgroundFiles < 1
  )
    throw new Error('Native file limits must be positive integers');
  if (limits.maxBackgroundFiles > limits.maxFiles)
    throw new Error('Background native files cannot exceed the total native file limit');
  return Layer.effect(
    NativeWork,
    Effect.gen(function* () {
      const files = yield* Semaphore.make(limits.maxFiles);
      const background = yield* Semaphore.make(limits.maxBackgroundFiles);
      return NativeWork.of({
        run: (lane, work) =>
          lane === 'foreground'
            ? files.withPermits(1)(work)
            : background.withPermits(1)(files.withPermits(1)(work)),
      });
    })
  );
}
