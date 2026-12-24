import { Cause, Context, Data, Effect, Fiber, Layer, Ref, Schema, Stream } from 'effect';
import { AckPolicy, type JsMsg } from 'nats';
import { ExtractionUnavailable } from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';
import { NatsBroker } from './broker.js';
import { ensureQuarantine, quarantineStream } from './quarantine.js';
import type { SubscriptionHealth } from './subscription.js';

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
const durable = 'color-extractor-operator-notifications';
const notFound = Schema.is(Schema.Struct({ code: Schema.Literal('404') }));

/** Chunks belong to the manifest that follows them, which is the record an operator recovers. */
function noticeOf(message: JsMsg) {
  const type = message.headers?.get('ce-type') ?? '';
  if (type.endsWith('.quarantine-chunk')) return undefined;
  return {
    id: (message.headers?.get('ce-id') ?? '').slice(0, 64),
    applicationId: 'color-extractor',
    kind: 'color-analysis-quarantine',
    subject: message.headers?.get('ce-originalsubject') ?? '',
    reason: (message.headers?.get('ce-reason') ?? '').toLowerCase(),
    sequence: message.seq,
  };
}

/** Routes every quarantined delivery to the operator destination until it accepts the notice. */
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
        const attributes = {
          'quarantine.id': notice.id,
          'quarantine.sequence': notice.sequence,
          'quarantine.reason': notice.reason,
        };
        yield* Effect.annotateCurrentSpan(attributes);
        const delivered = yield* Effect.tryPromise(async (signal) => {
          const response = await fetch(options.url, {
            method: 'POST',
            headers: {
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
            Effect.logError('Operator notification remains pending', {
              ...attributes,
              cause: error.cause,
            }).pipe(Effect.as(false))
          )
        );
        yield* Ref.set(healthy, delivered);
        if (delivered) message.ack();
        else message.nak(options.retryDelayMs ?? 30_000);
      });
      const running = yield* Ref.make(true);
      const worker = yield* Stream.fromAsyncIterable(
        messages,
        (cause) => new ExtractionUnavailable({ operation: 'read-notifications', cause })
      ).pipe(
        Stream.runForEach(notify),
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
