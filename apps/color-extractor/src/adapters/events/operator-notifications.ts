import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT } from '@wallpaperdb/events/schemas';
import {
  Cause,
  Clock,
  Context,
  Data,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schema,
  Stream,
} from 'effect';
import { AckPolicy, type JsMsg } from 'nats';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import { NatsBroker } from './broker.js';
import { ensureQuarantine, quarantineStream } from './quarantine.js';
import type { SubscriptionHealth } from './subscription.js';
import { continueTrace } from './trace.js';

export const OperatorNotificationHealth = Context.Service<SubscriptionHealth>(
  'wallpaperdb.color-extractor.events.OperatorNotificationHealth'
);
class OperatorNotificationRejectedError extends Data.TaggedError(
  'OperatorNotificationRejectedError'
)<{
  readonly message: string;
}> {}
interface Options {
  readonly url: string;
  readonly token: string;
  readonly retryDelayMs?: number;
  readonly shutdownTimeoutMs?: number;
}
const maxAttempts = 10;
const maxDelayMs = 60 * 60 * 1000;
const durable = 'color-extractor-operator-notifications';
const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));

function header(message: JsMsg, name: string) {
  return message.headers?.get(name) ?? '';
}

/** Quarantined uploads have no recovery command. Chunks belong to the manifest that follows them,
 * which is the record an operator recovers. */
function noticeOf(message: JsMsg) {
  const subject = header(message, 'ce-originalsubject');
  if (
    subject !== ASSET_ANALYSIS_INPUT_ACCEPTED_SUBJECT ||
    header(message, 'ce-type').endsWith('.quarantine-chunk')
  )
    return undefined;
  return {
    id: header(message, 'ce-id').slice(0, 64),
    applicationId: 'color-extractor',
    kind: 'color-analysis-quarantine',
    subject,
    reason: header(message, 'ce-reason').toLowerCase(),
    sequence: message.seq,
  };
}

function traceHeaders(span: Option.Option<Parameters<typeof trace.setSpan>[1]>) {
  const carrier: Record<string, string> = {};
  propagation.inject(
    Option.isSome(span) ? trace.setSpan(context.active(), span.value) : context.active(),
    carrier
  );
  return carrier;
}

/** Announces every quarantined analysis input. The quarantine record itself stays recoverable
 * when the operator destination refuses its last attempt. */
export function operatorNotificationLayer(options: Options) {
  return Layer.effect(
    OperatorNotificationHealth,
    Effect.gen(function* () {
      const service = yield* NatsBroker;
      yield* ensureQuarantine(service);
      yield* broker('inspect-notifications', () =>
        service.manager.consumers.info(quarantineStream, durable)
      ).pipe(
        Effect.catchIf(
          (error) => notFound(error.cause),
          () =>
            broker('create-notifications', () =>
              service.manager.consumers.add(quarantineStream, {
                durable_name: durable,
                ack_policy: AckPolicy.Explicit,
                ack_wait: 30_000_000_000,
                max_deliver: -1,
              })
            )
        )
      );
      const consumer = yield* broker('get-notifications', () =>
        service.client.consumers.get(quarantineStream, durable)
      );
      const messages = yield* Effect.acquireRelease(
        broker('consume-notifications', () => consumer.consume({ max_messages: 1 })),
        (messages) => Effect.sync(() => messages.stop())
      );
      const healthy = yield* Ref.make(true);
      const notify = Effect.fn('colors.operator.notify')(function* (message: JsMsg) {
        const notice = noticeOf(message);
        if (!notice) return message.ack();
        const started = yield* Clock.currentTimeMillis;
        const attempt = message.info.deliveryCount;
        const attributes = {
          'event.consumer': message.info.consumer,
          'event.delivery_attempt': attempt,
          'quarantine.id': notice.id,
          'quarantine.sequence': notice.sequence,
          'quarantine.reason': notice.reason,
        };
        yield* Effect.annotateCurrentSpan(attributes);
        const carrier = traceHeaders(yield* OtelTracer.currentOtelSpan.pipe(Effect.option));
        const delivered = yield* Effect.tryPromise(async (signal) => {
          const response = await fetch(options.url, {
            method: 'POST',
            headers: {
              ...carrier,
              authorization: `Bearer ${options.token}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(notice),
            signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
          });
          await response.body?.cancel();
          if (!response.ok)
            throw new OperatorNotificationRejectedError({
              message: `Operator destination answered ${response.status}`,
            });
        }).pipe(
          Effect.as(true),
          Effect.catch((error) =>
            Effect.logError('Operator notification was not accepted', {
              ...attributes,
              cause: error.cause,
            }).pipe(Effect.as(false))
          )
        );
        yield* Ref.set(healthy, delivered);
        const outcome = delivered ? 'Delivered' : attempt >= maxAttempts ? 'Exhausted' : 'Retry';
        if (outcome === 'Retry')
          message.nak(Math.min(maxDelayMs, (options.retryDelayMs ?? 30_000) * 2 ** (attempt - 1)));
        else message.ack();
        yield* Effect.annotateCurrentSpan({
          'event.outcome': outcome,
          'event.duration_ms': (yield* Clock.currentTimeMillis) - started,
        });
      });
      const running = yield* Ref.make(true);
      const worker = yield* Stream.fromAsyncIterable(
        messages,
        (cause) => new ExtractionUnavailable({ operation: 'read-notifications', cause })
      ).pipe(
        Stream.runForEach((message) => continueTrace(message, notify(message))),
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Operator notifications stopped', cause)
        ),
        Effect.ensuring(Ref.set(running, false)),
        Effect.forkScoped
      );
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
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
        check: () =>
          Effect.all([Ref.get(healthy), Ref.get(running)]).pipe(
            Effect.map(([healthy, running]) => healthy && running)
          ),
      };
    })
  );
}
