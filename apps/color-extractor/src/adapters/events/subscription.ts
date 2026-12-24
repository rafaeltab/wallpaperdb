import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import { Cause, Clock, Effect, Fiber, Ref, Schema, Stream } from 'effect';
import { AckPolicy, type JsMsg } from 'nats';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import { NatsBroker, type NatsEventsOptions } from './broker.js';
import { ensureQuarantine, quarantine } from './quarantine.js';

export interface SubscriptionHealth {
  check(): Effect.Effect<boolean>;
}
export interface Subscription<Input> {
  readonly stream: string;
  readonly durable: string;
  readonly subject: string;
  /** Prefix of the CloudEvent types its quarantine records carry. */
  readonly quarantineType: string;
  readonly translate: (message: JsMsg) => Input | undefined;
  readonly describe: (input: Input) => Readonly<Record<string, string>>;
  readonly handle: (input: Input) => Effect.Effect<
    {
      readonly outcome: string;
      /** The work read and measured an image. */
      readonly measured: boolean;
      /** Quarantine now: no further attempt can succeed. */
      readonly unavailable?: boolean;
    },
    ExtractionUnavailable
  >;
}
const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));

function retryDelay(message: JsMsg, options: NatsEventsOptions) {
  return Math.min(
    30_000,
    (options.retryDelayMs ?? 1000) * 2 ** Math.min(message.info.deliveryCount - 1, 5)
  );
}

const processMessage = Effect.fn('colors.events.consume')(function* <Input>(
  message: JsMsg,
  brokerService: NatsBroker,
  subscription: Subscription<Input>,
  options: NatsEventsOptions
) {
  const input = subscription.translate(message);
  const reject = (reason: string) =>
    quarantine(brokerService, message, reason, subscription.quarantineType);
  const started = yield* Clock.currentTimeMillis;
  let status = 'error';
  const attributes = {
    'event.subject': message.subject,
    'event.consumer': message.info.consumer,
    'event.delivery_attempt': message.info.deliveryCount,
    ...(input ? subscription.describe(input) : {}),
  };
  yield* Effect.annotateCurrentSpan(attributes);
  yield* Effect.gen(function* () {
    // A scoped heartbeat prevents the fixed 120-second ack deadline from racing legitimate work.
    yield* Effect.sleep('30 seconds').pipe(
      Effect.andThen(Effect.sync(() => message.working())),
      Effect.forever,
      Effect.forkScoped
    );
    if (!input) {
      yield* reject('Invalid');
      message.ack();
      status = 'validation_error';
      return;
    }
    if (message.info.deliveryCount > 3) {
      yield* reject('Exhausted');
      message.ack();
      return;
    }
    const result = yield* subscription
      .handle(input)
      .pipe(Effect.match({ onSuccess: (value) => value, onFailure: () => undefined }));
    yield* Effect.annotateCurrentSpan('event.outcome', result?.outcome ?? 'Failed');
    if (result?.unavailable) {
      yield* reject('Unavailable');
      message.ack();
      return;
    }
    if (result) {
      message.ack();
      status = 'success';
      if (result.measured) {
        const duration = (yield* Clock.currentTimeMillis) - started;
        yield* Effect.sync(() =>
          recordHistogram('color_extractor.consumer.process_duration_ms', duration, {
            'event.type': subscription.subject,
          })
        ).pipe(Effect.catchCause(() => Effect.void));
      }
      return;
    }
    if (message.info.deliveryCount >= 3) {
      yield* reject('Exhausted');
      message.ack();
      return;
    }
    message.nak(retryDelay(message, options));
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if (Cause.hasInterrupts(cause)) return yield* Effect.failCause(cause);
        message.nak(retryDelay(message, options));
        yield* Effect.logError('Color extraction delivery failed', cause);
      })
    ),
    Effect.onInterrupt(() => Effect.sync(() => message.nak(retryDelay(message, options)))),
    Effect.ensuring(
      Effect.gen(function* () {
        const duration = (yield* Clock.currentTimeMillis) - started;
        yield* Effect.annotateCurrentSpan('event.duration_ms', duration);
        yield* Effect.sync(() => {
          recordCounter('events.consumed.total', 1, { 'event.type': message.subject, status });
          recordHistogram('events.consume_duration_ms', duration, {
            'event.type': message.subject,
          });
        }).pipe(Effect.catchCause(() => Effect.void));
      })
    ),
    Effect.annotateLogs(attributes)
  );
});
function consumeMessage<Input>(
  message: JsMsg,
  brokerService: NatsBroker,
  subscription: Subscription<Input>,
  options: NatsEventsOptions
) {
  const carrier: Record<string, string> = {};
  for (const key of message.headers?.keys() ?? []) carrier[key] = message.headers?.get(key) ?? '';
  const parent = trace.getSpanContext(propagation.extract(context.active(), carrier));
  const effect = processMessage(message, brokerService, subscription, options);
  return parent ? effect.pipe(OtelTracer.withSpanContext(parent)) : effect;
}

/** One durable subscription with three attempts, backoff, heartbeats and lossless quarantine. */
export const subscribe = Effect.fnUntraced(function* <Input>(
  subscription: Subscription<Input>,
  options: NatsEventsOptions
) {
  const brokerService = yield* NatsBroker;
  const { client, manager, connection } = brokerService;
  const { durable } = subscription;
  yield* ensureQuarantine(brokerService);
  const config = {
    durable_name: durable,
    ack_policy: AckPolicy.Explicit,
    ack_wait: 120_000_000_000,
    max_deliver: -1,
    filter_subject: subscription.subject,
    max_ack_pending: 1000,
  };
  yield* broker('inspect-consumer', () =>
    manager.consumers.info(subscription.stream, durable)
  ).pipe(
    Effect.andThen(() =>
      broker('update-consumer', () =>
        manager.consumers.update(subscription.stream, durable, config)
      )
    ),
    Effect.catchIf(
      (error) => notFound(error.cause),
      () => broker('create-consumer', () => manager.consumers.add(subscription.stream, config))
    )
  );
  const consumer = yield* broker('get-consumer', () =>
    client.consumers.get(subscription.stream, durable)
  );
  const messages = yield* Effect.acquireRelease(
    broker('consume-uploads', () => consumer.consume({ max_messages: 1 })),
    (messages) => Effect.sync(() => messages.stop())
  );
  const accepting = yield* Ref.make(true);
  const healthy = yield* Ref.make(true);
  const worker = yield* Stream.fromAsyncIterable(
    messages,
    (cause) => new ExtractionUnavailable({ operation: 'read-uploads', cause })
  ).pipe(
    Stream.runForEach((message) =>
      Ref.get(accepting).pipe(
        Effect.flatMap((accept) =>
          accept ? consumeMessage(message, brokerService, subscription, options) : Effect.void
        )
      )
    ),
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        if (!Cause.hasInterrupts(cause))
          yield* Effect.logError('Color extraction consumer stopped', cause);
      })
    ),
    Effect.ensuring(Ref.set(healthy, false)),
    Effect.forkScoped
  );
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* Ref.set(healthy, false);
      yield* Ref.set(accepting, false);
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
  return {
    check: () => Ref.get(healthy).pipe(Effect.map((value) => value && !connection.isClosed())),
  };
});
