import { createHash } from 'node:crypto';
import { Cause, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { connect, type NatsConnection } from 'nats';
import {
  type AnnouncementAlert,
  AnnouncementFailure,
  AnnouncementOutbox,
} from '../../capabilities/announcements/index.js';
import { assetBrokerTransport } from '../nats/index.js';
import { currentTraceContext, observeWorkflow } from '../telemetry/index.js';

export class AnnouncementAlertHealth extends Context.Service<
  AnnouncementAlertHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.announcements.AnnouncementAlertHealth') {}
interface Options {
  readonly url: string;
  readonly credential: { readonly password: string };
  readonly applications: Readonly<
    Record<string, { readonly id: string; readonly serviceUser: string }>
  >;
  readonly pollMs: number;
  readonly shutdownTimeoutMs: number;
}
const broker = <A>(operation: string, work: () => Promise<A>) =>
  Effect.tryPromise({
    try: work,
    catch: (cause) => new AnnouncementFailure({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Capability alert transport failed', { operation }, Cause.fail(error))
    ),
    Effect.withSpan(`asset.announcements.broker.${operation}`)
  );

const notify = (connection: NatsConnection, alert: AnnouncementAlert) => {
  const id = createHash('sha256')
    .update(`capability-announcement:${alert.notificationId}`)
    .digest('hex');
  const context = alert.context ?? {
    occurrence: { source: 'https://wallpaperdb/asset', id: alert.id },
  };
  return observeWorkflow(
    'asset.announcements.notify-quarantine',
    context,
    {
      'event.id': id,
      'event.causation_id': context.occurrence.id,
      'event.causation_source': context.occurrence.source,
      ...(context.correlationId ? { 'event.correlation_id': context.correlationId } : {}),
      'asset.id': alert.assetId,
      'application.id': alert.applicationId,
      'announcement.id': alert.id,
    },
    Effect.gen(function* () {
      const traceContext = yield* currentTraceContext;
      yield* broker('notify-quarantine', () =>
        connection.jetstream().publish(
          'asset.operator.notifications',
          JSON.stringify({
            id,
            kind: 'capability-announcement-quarantine',
            subject: `asset.capabilities.${alert.id}`,
            reason: 'invalid',
            context: { ...context, ...traceContext },
          }),
          { msgID: `capability-announcement-notification:${id}`, timeout: 5000 }
        )
      );
      return 'notified' as const;
    })
  );
};

/** Tells the operator inbox about each quarantined announcement through its Asset's Creating
 * application. An alert stays durable until the broker accepts it. */
export function announcementAlertsLayer(options: Options) {
  return Layer.effect(
    AnnouncementAlertHealth,
    Effect.gen(function* () {
      const outbox = yield* AnnouncementOutbox;
      const connections = new Map<string, NatsConnection>();
      for (const application of Object.values(options.applications))
        connections.set(
          application.id,
          yield* Effect.acquireRelease(
            broker('connect', () =>
              connect({
                ...assetBrokerTransport(options.url),
                user: application.serviceUser,
                pass: options.credential.password,
                inboxPrefix: '_ASSET_INBOX.service',
                timeout: 5000,
                name: 'asset-announcement-alerts',
              })
            ),
            (connection) =>
              broker('drain', () => connection.drain()).pipe(
                Effect.interruptible,
                Effect.timeout(options.shutdownTimeoutMs),
                Effect.catchCause(() => Effect.promise(() => connection.close()))
              )
          )
        );
      const accepting = yield* Ref.make(true);
      const healthy = yield* Ref.make(true);
      const dispatch = Effect.gen(function* () {
        let routed = true;
        for (const alert of yield* outbox.pendingAlerts([...connections.keys()], 16)) {
          const connection = connections.get(alert.applicationId);
          if (!connection) {
            routed = false;
            yield* Effect.logError('Quarantined announcement has no configured application', {
              'announcement.id': alert.id,
              'application.id': alert.applicationId,
              cause: 'unconfigured-application',
            });
            continue;
          }
          yield* notify(connection, alert);
          yield* outbox.alerted(alert);
        }
        return routed;
      }).pipe(
        Effect.catch((error) =>
          Effect.logError(
            'Quarantined announcements remain unreported',
            { operation: error.operation },
            Cause.fail(error)
          ).pipe(Effect.as(false))
        )
      );
      const worker = yield* Effect.gen(function* () {
        while (yield* Ref.get(accepting)) {
          yield* Ref.set(healthy, yield* dispatch);
          yield* Effect.sleep(options.pollMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Capability alert worker stopped', cause)
        ),
        Effect.ensuring(Ref.set(healthy, false)),
        Effect.forkScoped
      );
      yield* Effect.addFinalizer(() =>
        Ref.set(accepting, false).pipe(
          Effect.andThen(
            Fiber.await(worker).pipe(
              Effect.interruptible,
              Effect.timeoutOrElse({
                duration: options.shutdownTimeoutMs,
                orElse: () => Fiber.interrupt(worker),
              })
            )
          )
        )
      );
      return {
        check: () =>
          Ref.get(healthy).pipe(
            Effect.map(
              (value) =>
                value && [...connections.values()].every((connection) => !connection.isClosed())
            )
          ),
      };
    })
  );
}
