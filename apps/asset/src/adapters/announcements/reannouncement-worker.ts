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

export function reannouncementWorkerLayer(options: Options) {
  return Layer.effect(
    ReannouncementHealth,
    Effect.gen(function* () {
      const reannouncement = yield* Reannouncement;
      yield* reannouncement.start;
      const accepting = yield* Ref.make(true);
      const healthy = yield* Ref.make(true);
      const reported = yield* Ref.make(false);
      /** Operators wait for this before they open a new Gateway projection version. */
      const reportEnd = Effect.gen(function* () {
        if ((yield* Ref.get(reported)) || !(yield* reannouncement.finished)) return;
        yield* Ref.set(reported, true);
        yield* Effect.logInfo('Every Asset has been compared with its last announcement');
      });
      const advance = reannouncement.advance(pageSize).pipe(
        Effect.tap((compared) => (compared === 0 ? reportEnd : Effect.void)),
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
