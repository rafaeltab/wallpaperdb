import { Effect, Schedule } from 'effect';
import type { JetStreamManager } from 'nats';
import { broker } from './broker.js';

interface DurableConsumer {
  readonly stream: string;
  readonly durable: string;
}

/** Waits until each consumer acknowledged every message its stream held at the start. */
export const catchUp = Effect.fn('catalogue.events.catch-up')(function* (
  manager: JetStreamManager,
  consumers: readonly DurableConsumer[]
) {
  yield* Effect.forEach(
    consumers,
    ({ stream, durable }) =>
      Effect.gen(function* () {
        const { state } = yield* broker('inspect stream', () => manager.streams.info(stream));
        const handled = broker('inspect consumer', () =>
          manager.consumers.info(stream, durable)
        ).pipe(
          Effect.map(
            (info) =>
              // A filtered consumer acknowledges only matching messages, so its floor can stay behind.
              (info.num_pending === 0 && info.num_ack_pending === 0) ||
              info.ack_floor.stream_seq >= state.last_seq
          )
        );
        yield* handled.pipe(
          Effect.repeat({ schedule: Schedule.spaced('250 millis'), until: (done) => done })
        );
      }),
    { concurrency: 'unbounded', discard: true }
  );
});
