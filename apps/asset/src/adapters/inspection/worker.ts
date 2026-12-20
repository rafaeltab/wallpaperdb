import { createHash } from 'node:crypto';
import { Cause, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { connect, type NatsConnection } from 'nats';
import {
  Inspection,
  InspectionFailure,
  InspectionStore,
} from '../../capabilities/inspection/index.js';
import { assetBrokerTransport } from '../nats/index.js';

export class InspectionHealth extends Context.Service<
  InspectionHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.inspection.InspectionHealth') {}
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
    catch: (cause) => new InspectionFailure({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Inspection operator transport failed', { operation }, Cause.fail(error))
    ),
    Effect.withSpan(`asset.inspection.broker.${operation}`)
  );

/** Inspects one Source at a time and routes exhausted inspection to the operator inbox
 * through the Creating application's channel. Durable state survives every failure. */
export function inspectionWorkerLayer(options: Options) {
  return Layer.effect(
    InspectionHealth,
    Effect.gen(function* () {
      const inspection = yield* Inspection;
      const store = yield* InspectionStore;
      const connections = new Map<string, NatsConnection>();
      for (const application of Object.values(options.applications)) {
        const connection = yield* Effect.acquireRelease(
          broker('connect', () =>
            connect({
              ...assetBrokerTransport(options.url),
              user: application.serviceUser,
              pass: options.credential.password,
              inboxPrefix: '_ASSET_INBOX.service',
              timeout: 5000,
              name: 'asset-source-inspection',
            })
          ),
          (connection) =>
            broker('drain', () => connection.drain()).pipe(
              Effect.interruptible,
              Effect.timeout(options.shutdownTimeoutMs),
              Effect.catchCause(() => Effect.promise(() => connection.close()))
            )
        );
        connections.set(application.id, connection);
      }
      const notify = Effect.gen(function* () {
        const { alerts, unroutable } = yield* store.pendingAlerts([...connections.keys()]);
        // Unroutable quarantines stay durable and unhealthy without holding back others.
        if (unroutable > 0)
          yield* Effect.logError(
            'Quarantined inspections have no configured application',
            { unroutable },
            Cause.fail(
              new InspectionFailure({
                operation: 'notify-quarantine',
                cause: 'unconfigured-application',
              })
            )
          );
        for (const alert of alerts) {
          const connection = connections.get(alert.applicationId);
          if (!connection) continue;
          const id = createHash('sha256')
            .update(`inspection:${alert.notificationId}`)
            .digest('hex');
          yield* broker('notify-quarantine', () =>
            connection.jetstream().publish(
              'asset.operator.notifications',
              JSON.stringify({
                id,
                kind: 'inspection-quarantine',
                subject: `asset.inspection.${alert.sourceId}`,
                reason: 'exhausted',
                ...(alert.context ? { context: alert.context } : {}),
              }),
              { msgID: `inspection-notification:${id}`, timeout: 5000 }
            )
          ).pipe(
            Effect.withSpan('asset.inspection.notify-quarantine', {
              attributes: {
                'event.id': id,
                'asset.id': alert.assetId,
                'source.id': alert.sourceId,
              },
            })
          );
          yield* store.alerted(alert);
        }
        return unroutable === 0;
      });
      const accepting = yield* Ref.make(true),
        alive = yield* Ref.make(true),
        healthy = yield* Ref.make(true);
      const worker = yield* Effect.gen(function* () {
        while (yield* Ref.get(accepting)) {
          const progress = yield* Effect.gen(function* () {
            const progress = yield* inspection.run(1);
            const notified = yield* notify;
            yield* Ref.set(healthy, notified && progress.failed === 0);
            return progress.completed + progress.failed;
          }).pipe(
            Effect.catch((error) =>
              Effect.logError(
                'Inspection remains durable while a dependency is unavailable',
                { operation: error.operation },
                Cause.fail(error)
              ).pipe(Effect.andThen(Ref.set(healthy, false)), Effect.as(0))
            )
          );
          // Continue immediately while work remains; otherwise poll.
          if (progress === 0) yield* Effect.sleep(options.pollMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Inspection worker stopped', cause)
        ),
        Effect.ensuring(Ref.set(alive, false)),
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
          Effect.all([Ref.get(healthy), Ref.get(alive)]).pipe(
            Effect.map(
              (values) =>
                values.every(Boolean) &&
                [...connections.values()].every((connection) => !connection.isClosed())
            )
          ),
      };
    })
  );
}
