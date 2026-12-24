import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { Cause, Clock, Effect, Fiber, Layer, Ref } from 'effect';
import { connect, type JsMsg } from 'nats';
import { WorkflowDelivery } from '../../capabilities/creation/index.js';
import {
  Deletion,
  DeletionFailure,
  DeletionStore,
  ErasureHealth,
} from '../../capabilities/deletion/index.js';
import type { WorkflowConfig } from '../../workflow-config.js';
import { observeWorkflow } from '../observation/index.js';
import { contributorErasedEvent, decodeEraseContributor } from './translation.js';

interface Options
  extends Pick<
    WorkflowConfig,
    'maxAttempts' | 'retryDelayMs' | 'pollMs' | 'shutdownTimeoutMs' | 'contributorErasure'
  > {
  readonly natsUrl: string;
}
const resultLeaseMs = 30_000;
const maxRetryDelayMs = 60_000;
const sweepMs = 60_000;
/** Well within the consumer's 30-second acknowledgement deadline. */
const progressMs = 10_000;

export function contributorErasureLayer(options: Options, connectToBroker = connect) {
  return Layer.effect(
    ErasureHealth,
    Effect.gen(function* () {
      const deletion = yield* Deletion;
      const store = yield* DeletionStore;
      const delivery = yield* WorkflowDelivery;
      const attempt = <A>(operation: string, run: () => Promise<A>) =>
        Effect.tryPromise({
          try: run,
          catch: (cause) => new DeletionFailure({ operation, cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError('Contributor erasure transport unavailable', {
              operation,
              cause: error.cause,
            })
          ),
          Effect.withSpan(`wallpaper.contributor-erasure.${operation}`)
        );
      const connection = yield* Effect.acquireRelease(
        attempt('connect', () => {
          const url = new URL(options.natsUrl);
          url.username = '';
          url.password = '';
          return connectToBroker({
            servers: url.toString(),
            user: options.contributorErasure.credential.user,
            pass: options.contributorErasure.credential.password,
            inboxPrefix: CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
            name: 'wallpaper-contributor-erasure',
            timeout: 2000,
            ...(url.protocol === 'tls:' ? { tls: {} } : {}),
          });
        }),
        (connected) =>
          attempt('drain', () => connected.drain()).pipe(
            Effect.interruptible,
            Effect.timeout(options.shutdownTimeoutMs),
            Effect.catchCause(() => Effect.promise(() => connected.close()))
          )
      );
      const consumer = yield* attempt('bind-commands', () =>
        connection
          .jetstream()
          .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER)
      );

      /** Keeps a reference only: the message names the contributor, and the stream already limits
       * how long that stays. User sends the command again until it gets the result. */
      const quarantine = (message: JsMsg, reason: 'invalid-erasure' | 'exhausted-erasure') => {
        const reference = { stream: CONTRIBUTOR_ERASURE_STREAM, sequence: message.seq };
        return delivery
          .quarantine(
            `${reference.stream}:${reference.sequence}`,
            JSON.stringify(reference),
            reason
          )
          .pipe(Effect.as(`quarantined-${reason}`));
      };
      const handle = (message: JsMsg) => {
        const command =
          message.subject === ERASE_CONTRIBUTOR_SUBJECT
            ? decodeEraseContributor(message.data)
            : null;
        const work = !command
          ? quarantine(message, 'invalid-erasure')
          : message.info.deliveryCount > options.maxAttempts
            ? quarantine(message, 'exhausted-erasure')
            : deletion
                .eraseContributor(command)
                .pipe(
                  Effect.flatMap((outcome) =>
                    outcome === 'conflict'
                      ? quarantine(message, 'invalid-erasure')
                      : Effect.succeed(outcome)
                  )
                );
        const progress = Effect.sync(() => message.working()).pipe(
          Effect.delay(progressMs),
          Effect.forever
        );
        return observeWorkflow(
          'wallpaper.contributor-erasure.consume-command',
          command
            ? {
                ...command.occurrence,
                type: ERASE_CONTRIBUTOR_SUBJECT,
                data: { commandId: command.commandId },
              }
            : undefined,
          {
            'event.subject': message.subject,
            'event.consumer': message.info.consumer,
            'event.delivery_attempt': message.info.deliveryCount,
          },
          Effect.raceFirst(work, progress)
        ).pipe(
          Effect.tap(() => Effect.sync(() => message.ack())),
          Effect.tapError(() =>
            Effect.sync(() =>
              message.nak(
                Math.min(
                  maxRetryDelayMs,
                  options.retryDelayMs * 2 ** Math.min(message.info.deliveryCount - 1, 16)
                )
              )
            )
          ),
          Effect.as(true)
        );
      };
      const receive = attempt('fetch', () => consumer.next({ expires: 1000 })).pipe(
        Effect.flatMap((message) => (message ? handle(message) : Effect.succeed(false)))
      );
      const send = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const result = yield* store.claimResult(new Date(now), new Date(now + resultLeaseMs));
        if (!result) return false;
        const event = contributorErasedEvent(result);
        yield* observeWorkflow(
          'wallpaper.contributor-erasure.publish-result',
          event,
          {
            'event.subject': CONTRIBUTOR_ERASED_SUBJECT,
            'event.consumer': 'wallpaper-contributor-erasure',
          },
          attempt('publish', () =>
            connection.jetstream().publish(CONTRIBUTOR_ERASED_SUBJECT, JSON.stringify(event), {
              msgID: `${event.source}#${event.id}`,
              timeout: 2000,
            })
          ).pipe(Effect.andThen(store.resultSent(result)), Effect.as('published'))
        );
        return true;
      });
      const sweep = deletion.removeExpiredErasures().pipe(Effect.as(false));

      const accepting = yield* Ref.make(true);
      const start = Effect.fnUntraced(function* (
        name: string,
        idleMs: number,
        work: Effect.Effect<boolean, { readonly operation: string; readonly cause: unknown }>
      ) {
        const healthy = yield* Ref.make(true);
        const fiber = yield* Effect.gen(function* () {
          while (yield* Ref.get(accepting)) {
            const outcome = yield* work.pipe(
              Effect.map((busy) => ({ busy, succeeded: true })),
              Effect.catch(({ operation, cause }) =>
                Effect.logError('Contributor erasure iteration failed', {
                  worker: name,
                  operation,
                  cause,
                }).pipe(Effect.as({ busy: false, succeeded: false }))
              )
            );
            yield* Ref.set(healthy, outcome.succeeded);
            if (!outcome.busy) yield* Effect.sleep(outcome.succeeded ? idleMs : options.pollMs);
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterrupts(cause)
              ? Effect.void
              : Effect.logError('Contributor erasure stopped', { worker: name, cause })
          ),
          Effect.ensuring(Ref.set(healthy, false)),
          Effect.forkScoped
        );
        return { healthy, fiber };
      });
      const receiver = yield* start('commands', options.pollMs, receive);
      const sender = yield* start('results', options.pollMs, send);
      const sweeper = yield* start('retention', sweepMs, sweep);
      yield* Effect.addFinalizer(() =>
        Ref.set(accepting, false).pipe(
          // The sweeper mostly sleeps and has nothing to finish.
          Effect.andThen(Fiber.interrupt(sweeper.fiber)),
          Effect.andThen(
            Effect.all([Fiber.await(receiver.fiber), Fiber.await(sender.fiber)], { concurrency: 2 })
          ),
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: options.shutdownTimeoutMs,
            orElse: () =>
              Effect.all([Fiber.interrupt(receiver.fiber), Fiber.interrupt(sender.fiber)], {
                concurrency: 2,
              }),
          }),
          Effect.asVoid
        )
      );
      return {
        check: () =>
          Effect.all([receiver, sender, sweeper].map(({ healthy }) => Ref.get(healthy))).pipe(
            Effect.map((checks) => checks.every(Boolean) && !connection.isClosed())
          ),
      };
    })
  );
}
