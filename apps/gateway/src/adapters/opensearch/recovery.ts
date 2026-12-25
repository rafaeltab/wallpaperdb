import { Effect, Schedule, Semaphore } from 'effect';

/** With the request that follows, this stays near the 30 seconds after which the NATS client
 * requests extra deliveries if every slot is held. */
const longestHold = '20 seconds';

/** Holds changes back while storage is down, which spreads their delivery attempts over a minute. */
export function storageRecovery<E>(probe: Effect.Effect<unknown, E>) {
  const probing = Semaphore.makeUnsafe(1);
  let failing = false;
  const recover = Effect.gen(function* () {
    if (!failing) return;
    yield* Effect.logWarning('Projection waits for storage');
    yield* probe.pipe(Effect.retry(Schedule.spaced('1 second')));
    failing = false;
  });
  return {
    recovered: Effect.suspend(() =>
      failing
        ? probing.withPermit(recover).pipe(Effect.timeoutOption(longestHold), Effect.ignore)
        : Effect.void
    ),
    failed: Effect.sync(() => {
      failing = true;
    }),
  };
}
