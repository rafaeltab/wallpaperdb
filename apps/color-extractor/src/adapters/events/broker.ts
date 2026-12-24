import { Context, Effect, Layer, Semaphore } from 'effect';
import { connect, type JetStreamClient, type JetStreamManager, type NatsConnection } from 'nats';
import { SourceColorEvents } from '../../capabilities/analysis/index.js';
import { ColorEvents, type ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import { colorEvents } from './colors.js';

export interface NatsEventsOptions {
  readonly url: string;
  readonly stream: string;
  readonly serviceName: string;
  readonly retryDelayMs?: number;
  readonly shutdownTimeoutMs?: number;
}
export interface EventsHealth {
  check(): Effect.Effect<boolean>;
}
export const EventsHealth = Context.Service<EventsHealth>(
  'wallpaperdb.color-extractor.events.EventsHealth'
);
export interface NatsBroker {
  readonly connection: NatsConnection;
  readonly client: JetStreamClient;
  readonly manager: JetStreamManager;
}
export const NatsBroker = Context.Service<NatsBroker>(
  'wallpaperdb.color-extractor.events.NatsBroker'
);
export function natsEventsLayer(
  options: NatsEventsOptions
): Layer.Layer<ColorEvents | SourceColorEvents | EventsHealth | NatsBroker, ExtractionUnavailable> {
  return Layer.effectContext(
    Effect.gen(function* () {
      const connection = yield* Effect.acquireRelease(
        broker('connect-events', () =>
          connect({ servers: options.url, name: options.serviceName, timeout: 5000 })
        ),
        (connection) =>
          broker('drain-events', () => connection.drain()).pipe(
            Effect.interruptible,
            Effect.timeout(options.shutdownTimeoutMs ?? 5000),
            Effect.catchCause(() => Effect.promise(() => connection.close()))
          )
      );
      const manager = yield* broker('create-event-manager', () =>
        connection.jetstreamManager({ timeout: 5000 })
      );
      yield* broker('inspect-event-stream', () => manager.streams.info(options.stream));
      const client = connection.jetstream({ timeout: 5000 });
      const colors = colorEvents(client, options.stream, yield* Semaphore.make(1));
      return Context.make(ColorEvents, colors.uploads).pipe(
        Context.add(SourceColorEvents, colors.sources),
        Context.add(NatsBroker, { connection, client, manager }),
        Context.add(EventsHealth, {
          check: () =>
            connection.isClosed()
              ? Effect.succeed(false)
              : broker('check-events', () => manager.streams.info(options.stream)).pipe(
                  Effect.match({ onSuccess: () => true, onFailure: () => false })
                ),
        })
      );
    })
  );
}
