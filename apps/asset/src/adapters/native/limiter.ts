import { Context, Effect, Layer, Semaphore } from 'effect';
import { z } from 'zod';

/** Foreground work serves a waiting request, such as Source intake. Background work is
 * asynchronous follow-up, such as supplementary Inspection. */
export type NativeLane = 'foreground' | 'background';
export interface NativeLimits {
  readonly maxFiles: number;
  readonly maxBackgroundFiles: number;
}
/** One deployment-wide budget for native image files. Background work holds a
 * background slot and a shared slot, so foreground work keeps the remaining capacity;
 * configuring equal limits deliberately lets background work use every slot.
 * Interruption while waiting or running releases every slot it held after the wrapped
 * work's own finalizers, including child-process reaping, have completed. */
export interface NativeWorkPort {
  readonly run: <A, E, R>(lane: NativeLane, work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}
export class NativeWork extends Context.Service<NativeWork, NativeWorkPort>()(
  'wallpaperdb.asset.native.NativeWork'
) {}
/** Initial deployment limits selected by #259; measured per-file budgets live with each path. */
export const initialNativeLimits: NativeLimits = { maxFiles: 2, maxBackgroundFiles: 1 };

/** The single owner of valid native limits, shared by deployment configuration. */
export const nativeLimitsSchema = z
  .object({
    maxFiles: z.number().int().min(1).max(64),
    maxBackgroundFiles: z.number().int().min(1).max(64),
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
      return NativeWork.of({
        run: (lane, work) =>
          lane === 'foreground'
            ? files.withPermits(1)(work)
            : background.withPermits(1)(files.withPermits(1)(work)),
      });
    })
  );
}
