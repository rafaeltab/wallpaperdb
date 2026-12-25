import { Cause, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { Reannouncement } from '../../capabilities/announcements/index.js';

export class ReannouncementHealth extends Context.Service<
  ReannouncementHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.announcements.ReannouncementHealth') {}
interface Options {
  readonly pollMs: number;
  readonly shutdownTimeoutMs: number;
}
const pageSize = 100;

/** Startup makes this process's support the announced one; the worker then brings existing Assets
 * up to date page by page. */
export function reannouncementWorkerLayer(options: Options) {
  return Layer.effect(
    ReannouncementHealth,
    Effect.gen(function* () {
      const reannouncement = yield* Reannouncement;
      yield* reannouncement.start;
      const accepting = yield* Ref.make(true);
      const healthy = yield* Ref.make(true);
      const advance = reannouncement.advance(pageSize).pipe(
        Effect.tap(() => Ref.set(healthy, true)),
        Effect.catch((error) =>
          Effect.logError(
            'Changed capabilities remain unannounced',
            { operation: error.operation },
            Cause.fail(error)
          ).pipe(Effect.andThen(Ref.set(healthy, false)), Effect.as(0))
        )
      );
      const worker = yield* Effect.gen(function* () {
        while (yield* Ref.get(accepting))
          if ((yield* advance) === 0) yield* Effect.sleep(options.pollMs);
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Capability reannouncement stopped', cause)
        ),
        Effect.ensuring(Ref.set(healthy, false)),
        Effect.forkScoped
      );
      yield* Effect.addFinalizer(() =>
        Ref.set(accepting, false).pipe(
          Effect.andThen(
            Fiber.await(worker).pipe(
              Effect.interruptible,
              Effect.timeoutOrElse({
                duration: options.shutdownTimeoutMs,
                orElse: () => Fiber.interrupt(worker),
              })
            )
          )
        )
      );
      return { check: () => Ref.get(healthy) };
    })
  );
}
