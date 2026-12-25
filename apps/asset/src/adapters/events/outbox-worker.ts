import { Cause, Effect, Fiber, Ref } from 'effect';
import type { NatsBroker, NatsEventsOptions } from './broker.js';

export interface OutboxWorkerHealth {
  check(): Effect.Effect<boolean>;
}
interface OutboxError {
  readonly operation: string;
  readonly cause: unknown;
}
/** Publishes pending rows until the scope ends. A failed row stays pending and is retried on
 * every later poll, while the reported health stays degraded. */
export const outboxWorker = Effect.fnUntraced(function* <Row>(
  service: NatsBroker,
  options: Pick<NatsEventsOptions, 'outboxPollMs' | 'shutdownTimeoutMs'>,
  outbox: {
    readonly pending: () => Effect.Effect<readonly Row[], OutboxError>;
    /** The size of a full batch, after which the next one follows at once. */
    readonly batch?: number;
    readonly publish: (row: Row) => Effect.Effect<void, OutboxError>;
    readonly describe: (row: Row) => Readonly<Record<string, string>>;
  }
) {
  const accepting = yield* Ref.make(true);
  const healthy = yield* Ref.make(false);
  const dispatch = Effect.gen(function* () {
    const rows = yield* outbox.pending();
    let succeeded = true;
    for (const row of rows) {
      if (!(yield* Ref.get(accepting))) return { succeeded: false, full: false };
      const published = yield* outbox.publish(row).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logError('Asset outbox publication remains pending', {
            operation: error.operation,
            cause: error.cause,
            ...outbox.describe(row),
          }).pipe(Effect.as(false))
        )
      );
      succeeded = succeeded && published;
    }
    return { succeeded, full: rows.length === outbox.batch };
  });
  const poll = Effect.gen(function* () {
    const { succeeded, full } = yield* dispatch.pipe(
      Effect.catch((error) =>
        Effect.logError('Asset outbox unavailable', {
          operation: error.operation,
          cause: error.cause,
        }).pipe(Effect.as({ succeeded: false, full: false }))
      )
    );
    yield* Ref.set(healthy, succeeded);
    return succeeded && full;
  });
  // Resolve the first bounded batch before exposing readiness. Failures leave
  // the service degraded; normal periodic polling owns recovery.
  let more = yield* poll;
  const worker = yield* Effect.gen(function* () {
    while (yield* Ref.get(accepting)) {
      if (!more) yield* Effect.sleep(options.outboxPollMs ?? 1000);
      if (yield* Ref.get(accepting)) more = yield* poll;
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause) ? Effect.void : Effect.logError('Asset outbox stopped', cause)
    ),
    Effect.ensuring(Ref.set(healthy, false)),
    Effect.forkScoped
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.set(healthy, false);
      yield* Ref.set(accepting, false);
      yield* Fiber.await(worker).pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: options.shutdownTimeoutMs ?? 5000,
          orElse: () => Fiber.interrupt(worker),
        })
      );
    })
  );
  return {
    check: () =>
      Effect.all([Ref.get(healthy), Ref.get(accepting)]).pipe(
        Effect.map(([healthy, accepting]) => healthy && accepting && !service.connection.isClosed())
      ),
  };
});
