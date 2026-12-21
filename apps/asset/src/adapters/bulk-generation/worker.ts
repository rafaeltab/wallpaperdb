import { createHash } from 'node:crypto';
import { Cause, Context, Effect, Fiber, Layer, Ref } from 'effect';
import { connect, type NatsConnection } from 'nats';
import {
  BulkGeneration,
  BulkGenerationFailure,
  BulkGenerationStore,
} from '../../capabilities/bulk-generation/index.js';
import { assetBrokerTransport } from '../nats/index.js';
import { currentTraceContext, observeWorkflow } from '../telemetry/index.js';

export class BulkGenerationHealth extends Context.Service<
  BulkGenerationHealth,
  { readonly check: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.bulk-generation.BulkGenerationHealth') {}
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
    catch: (cause) => new BulkGenerationFailure({ operation, cause }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logError('Bulk generation operator transport failed', { operation }, Cause.fail(error))
    ),
    Effect.withSpan(`asset.bulk-generation.broker.${operation}`)
  );

/** Plans one claimed plan and executes one claimed run at a time, and routes each failed file of
 * a run to the operator inbox through its Asset's Creating application, with the run and Asset
 * that identify it and the recovery it needs. Durable state survives every failure. */
export function bulkGenerationWorkerLayer(options: Options) {
  return Layer.effect(
    BulkGenerationHealth,
    Effect.gen(function* () {
      const bulkGeneration = yield* BulkGeneration;
      const store = yield* BulkGenerationStore;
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
              name: 'asset-bulk-generation',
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
        // Unroutable failures stay durable and unhealthy without holding back others.
        if (unroutable > 0)
          yield* Effect.logError(
            'Failed bulk generation files have no configured application',
            { unroutable },
            Cause.fail(
              new BulkGenerationFailure({
                operation: 'notify-failure',
                cause: 'unconfigured-application',
              })
            )
          );
        for (const alert of alerts) {
          const connection = connections.get(alert.applicationId);
          if (!connection) continue;
          const id = createHash('sha256')
            .update(`bulk-generation:${alert.notificationId}`)
            .digest('hex');
          const context = {
            occurrence: { source: 'https://wallpaperdb/asset/bulk-generation', id: alert.runId },
            correlationId: alert.runId,
          };
          yield* observeWorkflow(
            'asset.bulk-generation.notify-failure',
            context,
            {
              'event.id': id,
              'event.causation_id': context.occurrence.id,
              'event.causation_source': context.occurrence.source,
              'event.correlation_id': context.correlationId,
              'asset.id': alert.assetId,
              'application.id': alert.applicationId,
              'bulk_generation.run_id': alert.runId,
              'bulk_generation.notification_id': alert.notificationId,
            },
            Effect.gen(function* () {
              const traceContext = yield* currentTraceContext;
              yield* broker('notify-failure', () =>
                connection.jetstream().publish(
                  'asset.operator.notifications',
                  JSON.stringify({
                    id,
                    kind: 'bulk-generation-quarantine',
                    subject: `asset.bulk-generation.${alert.runId}.${alert.assetId}`,
                    reason: 'exhausted',
                    recovery: 'new-scoped-plan',
                    context: { ...context, ...traceContext },
                  }),
                  { msgID: `bulk-generation-notification:${id}`, timeout: 5000 }
                )
              );
              return 'notified' as const;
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
          const progressed = yield* Effect.gen(function* () {
            const planned = yield* bulkGeneration.advance();
            const executed = yield* bulkGeneration.execute();
            yield* Ref.set(healthy, yield* notify);
            return planned.progressed || executed.progressed;
          }).pipe(
            Effect.catch((error) =>
              Effect.logError(
                'Bulk generation remains durable while a dependency is unavailable',
                { operation: error.operation },
                Cause.fail(error)
              ).pipe(Effect.andThen(Ref.set(healthy, false)), Effect.as(false))
            )
          );
          // Continue immediately while plans or runs progress; otherwise poll.
          if (!progressed) yield* Effect.sleep(options.pollMs);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterrupts(cause)
            ? Effect.void
            : Effect.logError('Bulk generation worker stopped', cause)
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
