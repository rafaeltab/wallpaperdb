import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_USER_INBOX,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { Cause, Clock, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { connect, type JsMsg } from 'nats';
import { ErasureCommands, ErasureFailure } from '../../capabilities/erasure/index.js';
import {
  AttachmentDelivery,
  type AttachmentFailure,
} from '../../capabilities/picture-attachments/index.js';
import { Database } from '../database/index.js';
import { monitorDependency, observeWorkflow } from '../observations/index.js';
import { confirmCommand } from './persistence.js';
import { decodeContributorErased, erasureCommandEvent } from './translation.js';

export interface ErasureBrokerOptions {
  readonly natsUrl: string;
  readonly asset: { readonly user: string; readonly password: string };
  readonly wallpaper: { readonly user: string; readonly password: string };
  readonly maxAttempts: number;
  readonly retryDelayMs: number;
  readonly pollMs: number;
  readonly shutdownTimeoutMs: number;
}
export interface ErasureBrokerHealth {
  check(): Effect.Effect<boolean>;
}
export const ErasureBrokerHealth = Context.Service<ErasureBrokerHealth>(
  'wallpaperdb.user.erasure.ErasureBrokerHealth'
);

const eraseOwnerSubject = 'asset.commands.user.erase-owner';
const maxRetryDelayMs = 60_000;

const attempt = <A>(operation: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => new ErasureFailure({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Erasure transport unavailable', { operation, cause: error.cause })
    ),
    Effect.withSpan(`erasure.broker.${operation}`)
  );

/** Asset's answers arrive with those to the picture commands, which picture-attachments consumes. */
export const erasureBrokerLayer = (options: ErasureBrokerOptions) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const database = yield* Database;
      const delivery = yield* AttachmentDelivery;
      const open = (
        name: string,
        inboxPrefix: string,
        { user, password }: ErasureBrokerOptions['asset']
      ) =>
        Effect.acquireRelease(
          attempt(`connect-${name}`, () => {
            const url = new URL(options.natsUrl);
            url.username = '';
            url.password = '';
            return connect({
              servers: url.toString(),
              user,
              pass: password,
              inboxPrefix,
              name: `user-erasure-${name}`,
              timeout: 2000,
              ...(url.protocol === 'tls:' ? { tls: {} } : {}),
            });
          }),
          (connection) =>
            attempt(`drain-${name}`, () => connection.drain()).pipe(
              Effect.interruptible,
              Effect.timeout(options.shutdownTimeoutMs),
              Effect.catchCause(() => Effect.promise(() => connection.close()))
            )
        );
      const asset = yield* open('asset', '_ASSET_INBOX.user', options.asset);
      const wallpaper = yield* open('wallpaper', CONTRIBUTOR_ERASURE_USER_INBOX, options.wallpaper);
      const consumer = yield* attempt('bind-results', () =>
        wallpaper
          .jetstream()
          .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_RESULTS_CONSUMER)
      );

      const commands = ErasureCommands.of({
        send: Effect.fnUntraced(function* (command) {
          const [connection, subject] =
            command.target === 'wallpapers'
              ? [wallpaper, ERASE_CONTRIBUTOR_SUBJECT]
              : [asset, eraseOwnerSubject];
          const event = erasureCommandEvent(command, new Date(yield* Clock.currentTimeMillis));
          yield* observeWorkflow(
            'erasure.send-command',
            event,
            {
              'event.subject': subject,
              'event.consumer': 'user-erasure-commands',
              'event.delivery_attempt': command.attempts + 1,
            },
            attempt('publish', () =>
              connection.jetstream().publish(subject, JSON.stringify(event), {
                msgID: `${event.source}#${event.id}`,
                timeout: 2000,
              })
            ).pipe(Effect.as('published'))
          ).pipe(monitorDependency(`erasure-${command.target}`));
        }),
      });

      /** The unconfirmed command is sent again, so a reference is enough to investigate. */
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
      const handle = (message: JsMsg): Effect.Effect<void, ErasureFailure | AttachmentFailure> => {
        const decoded =
          message.subject === CONTRIBUTOR_ERASED_SUBJECT
            ? decodeContributorErased(message.data)
            : null;
        const work: Effect.Effect<string, ErasureFailure | AttachmentFailure> = !decoded
          ? quarantine(message, 'invalid-erasure')
          : message.info.deliveryCount > options.maxAttempts
            ? quarantine(message, 'exhausted-erasure')
            : confirmCommand(database, decoded.confirmation);
        return observeWorkflow(
          'erasure.consume-result',
          decoded
            ? { ...decoded.context, data: { commandId: decoded.confirmation.commandId } }
            : undefined,
          {
            'event.subject': message.subject,
            'event.consumer': message.info.consumer,
            'event.delivery_attempt': message.info.deliveryCount,
          },
          work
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
          )
        );
      };
      const accepting = yield* Ref.make(true);
      const healthy = yield* Ref.make(true);
      const receiver = yield* Effect.gen(function* () {
        while (yield* Ref.get(accepting)) {
          const succeeded = yield* attempt('fetch', () => consumer.next({ expires: 1000 })).pipe(
            Effect.flatMap((message) => (message ? handle(message) : Effect.void)),
            Effect.match({ onSuccess: () => true, onFailure: () => false })
          );
          yield* Ref.set(healthy, succeeded);
          if (!succeeded) yield* Effect.sleep(options.pollMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Contributor erasure results stopped', { cause })
        ),
        Effect.ensuring(Ref.set(healthy, false)),
        Effect.forkScoped
      );
      yield* Effect.addFinalizer(() =>
        Ref.set(accepting, false).pipe(
          Effect.andThen(Fiber.await(receiver)),
          Effect.interruptible,
          Effect.timeoutOrElse({
            duration: options.shutdownTimeoutMs,
            orElse: () => Fiber.interrupt(receiver),
          }),
          Effect.asVoid
        )
      );
      return Context.make(ErasureCommands, commands).pipe(
        Context.add(ErasureBrokerHealth, {
          check: () =>
            Ref.get(healthy).pipe(
              Effect.map((receiving) => receiving && !asset.isClosed() && !wallpaper.isClosed())
            ),
        })
      );
    })
  );
