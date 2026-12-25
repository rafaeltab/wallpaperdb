import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import {
  Cause,
  Clock,
  Context,
  Data,
  Effect,
  Exit,
  Fiber,
  Layer,
  Metric,
  Ref,
  Schema,
  Stream,
} from 'effect';
import { WALLPAPER_DELETED_SUBJECT } from '@wallpaperdb/events/schemas';
import { AckPolicy, type JsMsg } from 'nats';
import { Maintenance, MaintenanceFailure } from '../../capabilities/maintenance/index.js';
import { broker, EventsBroker, type EventsOptions } from './broker.js';
import { translateOwnership } from './translation.js';
import { ensureQuarantine, quarantine } from './quarantine.js';
import { checkEventRetention } from './retention.js';

class LegacyConsumerRecoveryError extends Data.TaggedError('LegacyConsumerRecoveryError')<{
  readonly message: string;
}> {}

export interface ConsumerHealth {
  check(): Effect.Effect<boolean>;
}
export const ConsumerHealth = Context.Service<ConsumerHealth>(
  'wallpaperdb.user.events.ConsumerHealth'
);
const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));
const retryDelay = (message: JsMsg, options: EventsOptions) =>
  Math.min(
    30_000,
    (options.retryDelayMs ?? 1000) * 2 ** Math.min(message.info.deliveryCount - 1, 5)
  );

interface DeliveryFailures {
  latestSequence: number;
}
function recordFailure(failures: DeliveryFailures, message: JsMsg) {
  failures.latestSequence = Math.max(failures.latestSequence, message.info.streamSequence);
}

const processMessage = Effect.fn('profiles.events.consume')(function* (
  message: JsMsg,
  service: EventsBroker,
  maintenance: Maintenance,
  options: EventsOptions,
  pendingFailures: DeliveryFailures,
  durable: string
) {
  const input = translateOwnership(message.subject, message.data, message.headers);
  const started = yield* Clock.currentTimeMillis;
  const attributes = {
    'event.subject': message.subject,
    'event.consumer': durable,
    'event.delivery_attempt': message.info.deliveryCount,
    ...(input.kind === 'invalid' ? {} : input.attributes),
  };
  yield* Effect.annotateCurrentSpan(attributes);
  return yield* Effect.gen(function* () {
    if (input.kind === 'invalid') {
      yield* quarantine(service, message, 'invalid');
      message.ack();
      return input.reason;
    }
    if (message.info.deliveryCount > 3) {
      yield* quarantine(service, message, 'exhausted');
      message.ack();
      return 'error' as const;
    }
    const change =
      input.kind === 'ownership'
        ? maintenance.recordWallpaperOwnership(input.ownership)
        : input.kind === 'deletion'
          ? maintenance.wallpaperDeleted(input.wallpaperId)
          : maintenance.recordAssetCapabilities(input.capabilities);
    const completed = yield* change.pipe(
      Effect.match({ onSuccess: () => true, onFailure: () => false })
    );
    if (!completed) {
      recordFailure(pendingFailures, message);
      if (message.info.deliveryCount < 3) {
        message.nak(retryDelay(message, options));
        return 'error' as const;
      }
      yield* quarantine(service, message, 'exhausted');
    }
    message.ack();
    return completed ? ('success' as const) : ('error' as const);
  }).pipe(
    Effect.onExit((exit) =>
      Effect.gen(function* () {
        const duration = (yield* Clock.currentTimeMillis) - started;
        const status = Exit.isSuccess(exit) ? exit.value : 'error';
        yield* Effect.annotateCurrentSpan({
          'event.outcome': status,
          'event.duration_ms': duration,
        });
        yield* Effect.logInfo('Wallpaper ownership delivery finished', {
          ...attributes,
          'event.outcome': status,
          'event.duration_ms': duration,
        });
        yield* Metric.update(
          Metric.counter('events.consumed.total', {
            incremental: true,
            attributes: { 'event.type': message.subject, status },
          }),
          1
        );
        if (status !== 'parse_error' && status !== 'validation_error')
          yield* Metric.update(
            Metric.histogram('events.consume_duration_ms', {
              boundaries: [1, 10, 100, 1000, 30000],
              attributes: { 'event.type': message.subject },
            }),
            duration
          );
      })
    )
  );
});
function consumeMessage(
  message: JsMsg,
  service: EventsBroker,
  maintenance: Maintenance,
  options: EventsOptions,
  pendingFailures: DeliveryFailures,
  durable: string
) {
  const carrier: Record<string, string> = {};
  for (const key of ['traceparent', 'tracestate']) {
    const value = message.headers?.get(key);
    if (value) carrier[key] = value;
  }
  const parent = trace.getSpanContext(propagation.extract(context.active(), carrier));
  const effect = Effect.gen(function* () {
    yield* Effect.sleep('10 seconds').pipe(
      Effect.andThen(Effect.sync(() => message.working())),
      Effect.forever,
      Effect.forkScoped
    );
    yield* processMessage(message, service, maintenance, options, pendingFailures, durable);
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) => {
      if (Cause.hasInterrupts(cause)) return Effect.failCause(cause);
      recordFailure(pendingFailures, message);
      message.nak(retryDelay(message, options));
      return Effect.logError('Wallpaper ownership delivery failed', cause);
    }),
    Effect.onInterrupt(() => Effect.sync(() => message.nak(retryDelay(message, options))))
  );
  return parent ? effect.pipe(OtelTracer.withSpanContext(parent)) : effect;
}
function ownershipSubscription(
  service: EventsBroker,
  maintenance: Maintenance,
  options: EventsOptions,
  stream: string,
  durable: string,
  subject: string
) {
  return Effect.gen(function* () {
    // The durable is shared across replicas. A retry can finish elsewhere, so
    // remember only a bounded high-water mark and reconcile it with broker ACKs.
    const pendingFailures: DeliveryFailures = { latestSequence: 0 };
    const configuration = {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      ack_wait: 30_000_000_000,
      max_deliver: -1,
      filter_subject: subject,
      max_ack_pending: 1000,
    };
    yield* broker('inspect-ownership-consumer', () =>
      service.manager.consumers.info(stream, durable)
    ).pipe(
      Effect.flatMap((existing) => {
        if ((existing.config.max_deliver ?? -1) > 0 && existing.num_redelivered > 0)
          return Effect.fail(
            new MaintenanceFailure({
              operation: 'legacy-consumer-recovery',
              cause: new LegacyConsumerRecoveryError({
                message: `Recreate ${stream}/${durable} from sequence ${existing.ack_floor.stream_seq + 1} after stopping replicas; legacy deliveries may have exhausted their limit`,
              }),
            })
          );
        return broker('update-ownership-consumer', () =>
          service.manager.consumers.update(stream, durable, configuration)
        );
      }),
      Effect.catchIf(
        (failure) => notFound(failure.cause),
        () =>
          broker('create-ownership-consumer', () =>
            service.manager.consumers.add(stream, configuration)
          )
      )
    );
    const consumer = yield* broker('get-ownership-consumer', () =>
      service.client.consumers.get(stream, durable)
    );
    const messages = yield* Effect.acquireRelease(
      broker('consume-ownership', () => consumer.consume({ max_messages: 1 })),
      (messages) => Effect.sync(() => messages.stop())
    );
    const accepting = yield* Ref.make(true);
    const healthy = yield* Ref.make(true);
    const worker = yield* Stream.fromAsyncIterable(
      messages,
      (cause) => new MaintenanceFailure({ operation: 'read-ownership', cause })
    ).pipe(
      Stream.runForEach((message) =>
        Ref.get(accepting).pipe(
          Effect.flatMap((accept) =>
            accept
              ? consumeMessage(message, service, maintenance, options, pendingFailures, durable)
              : Effect.void
          )
        )
      ),
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.void
          : Effect.logError('Ownership consumer stopped', cause)
      ),
      Effect.ensuring(Ref.set(healthy, false)),
      Effect.forkScoped
    );
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* Ref.set(accepting, false);
        yield* Ref.set(healthy, false);
        messages.stop();
        yield* Fiber.await(worker).pipe(
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: options.shutdownTimeoutMs ?? 5000,
            orElse: () => Fiber.interrupt(worker),
          })
        );
      })
    );
    return ConsumerHealth.of({
      check: () =>
        Effect.gen(function* () {
          if (!(yield* Ref.get(healthy)) || service.connection.isClosed()) return false;
          const observed = pendingFailures.latestSequence;
          if (observed === 0) return true;
          const state = yield* broker('reconcile-ownership-deliveries', () =>
            service.manager.consumers.info(stream, durable)
          ).pipe(Effect.match({ onSuccess: (state) => state, onFailure: () => null }));
          if (!state || state.ack_floor.stream_seq < observed) return false;
          // A later failure may have arrived while querying the shared consumer.
          if (pendingFailures.latestSequence === observed) pendingFailures.latestSequence = 0;
          return pendingFailures.latestSequence === 0;
        }),
    });
  });
}

export const ownershipConsumerLayer = (options: EventsOptions) =>
  Layer.effect(
    ConsumerHealth,
    Effect.gen(function* () {
      const service = yield* EventsBroker;
      const maintenance = yield* Maintenance;
      for (const stream of [options.stream, 'ASSET']) yield* checkEventRetention(service, stream);
      yield* ensureQuarantine(service);
      const published = yield* ownershipSubscription(
        service,
        maintenance,
        options,
        options.stream,
        'user-wallpaper-publication-ownership',
        'wallpaper.published'
      );
      const deleted = yield* ownershipSubscription(
        service,
        maintenance,
        options,
        options.stream,
        'user-wallpaper-deletion',
        WALLPAPER_DELETED_SUBJECT
      );
      const capabilities = yield* ownershipSubscription(
        service,
        maintenance,
        options,
        'ASSET',
        'user-asset-capabilities',
        'asset.capabilities'
      );
      return ConsumerHealth.of({
        check: () =>
          Effect.forEach([published, deleted, capabilities], (subscription) =>
            subscription.check()
          ).pipe(Effect.map((checks) => checks.every(Boolean))),
      });
    })
  );
