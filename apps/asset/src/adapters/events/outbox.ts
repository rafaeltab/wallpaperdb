import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { WallpaperVariantAvailableEventSchema } from '@wallpaperdb/events/schemas';
import { Clock, Context, Effect, Exit, Layer, Metric } from 'effect';
import { headers } from 'nats';
import { CatalogOutbox, type AvailableNotification } from '../../capabilities/catalog/index.js';
import { broker, BrokerFailure, NatsBroker, type NatsEventsOptions } from './broker.js';
import { outboxWorker, type OutboxWorkerHealth } from './outbox-worker.js';
export type OutboxHealth = OutboxWorkerHealth;
export const OutboxHealth = Context.Service<OutboxHealth>('wallpaperdb.asset.events.OutboxHealth');
// Keep the historical CloudEvent source and deduplication key across the service rename.
// See the service upgrade guide before changing persistent event identities.
const publish = Effect.fn('asset.events.publish-envelope')(function* (
  service: NatsBroker,
  options: NatsEventsOptions,
  notification: AvailableNotification
) {
  const { id, timestamp, variant } = notification;
  const parsed = WallpaperVariantAvailableEventSchema.safeParse({
    eventId: id,
    eventType: 'wallpaper.variant.available',
    timestamp,
    variant: { ...variant, aspectRatio: variant.width / variant.height },
  });
  if (!parsed.success)
    return yield* Effect.fail(
      new BrokerFailure({ operation: 'encode-availability', cause: parsed.error })
    ).pipe(
      Effect.tapError((error) =>
        Effect.logError('Invalid asset notification', { cause: error.cause })
      )
    );
  const metadata = headers();
  for (const [key, value] of Object.entries({
    'content-type': 'application/json',
    'ce-specversion': '1.0',
    'ce-source': 'https://wallpaperdb/media',
    'ce-id': id,
    'ce-type': 'wallpaper.variant.available',
    'ce-time': timestamp,
    'ce-causationid': notification.causationId,
    'ce-causationsource': notification.causationSource,
    ...(notification.correlationId ? { 'ce-correlationid': notification.correlationId } : {}),
    ...(notification.traceparent ? { traceparent: notification.traceparent } : {}),
    ...(notification.tracestate ? { tracestate: notification.tracestate } : {}),
  }))
    metadata.set(key, value);
  yield* broker('publish-availability', () =>
    service.client.publish('wallpaper.variant.available', JSON.stringify(parsed.data), {
      headers: metadata,
      msgID: JSON.stringify(['https://wallpaperdb/media', id]),
      expect: { streamName: options.stream },
      timeout: 5000,
    })
  );
});
function publishNotification(
  service: NatsBroker,
  options: NatsEventsOptions,
  notification: AvailableNotification
) {
  const parent = trace.getSpanContext(
    propagation.extract(context.active(), {
      traceparent: notification.traceparent,
      tracestate: notification.tracestate,
    })
  );
  const attributes = {
    'event.source': 'https://wallpaperdb/media',
    'event.id': notification.id,
    'event.type': 'wallpaper.variant.available',
    'event.causation_id': notification.causationId,
    'event.causation_source': notification.causationSource,
    'wallpaper.id': notification.variant.wallpaperId,
    ...(notification.correlationId ? { 'event.correlation_id': notification.correlationId } : {}),
  };
  const effect = Effect.gen(function* () {
    yield* Effect.annotateCurrentSpan(attributes);
    const started = yield* Clock.currentTimeMillis;
    return yield* publish(service, options, notification).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          const duration = (yield* Clock.currentTimeMillis) - started;
          const outcome = Exit.isSuccess(exit) ? 'published' : 'failed';
          yield* Effect.annotateCurrentSpan({
            'event.duration_ms': duration,
            'event.outcome': outcome,
          });
          yield* Effect.logInfo('Asset availability publication finished', {
            'event.duration_ms': duration,
            'event.outcome': outcome,
          });
          yield* Metric.update(
            Metric.counter('events.published.total', {
              incremental: true,
              attributes: {
                'event.type': 'wallpaper.variant.available',
                status: Exit.isSuccess(exit) ? 'success' : 'error',
              },
            }),
            1
          );
          yield* Metric.update(
            Metric.histogram('events.publish_duration_ms', {
              boundaries: [1, 10, 100, 1000, 5000],
              attributes: { 'event.type': 'wallpaper.variant.available' },
            }),
            duration
          );
        })
      )
    );
  }).pipe(Effect.annotateLogs(attributes), Effect.withSpan('asset.events.publish'));
  return parent ? effect.pipe(OtelTracer.withSpanContext(parent)) : effect;
}
export function natsOutboxLayer(
  options: NatsEventsOptions
): Layer.Layer<OutboxHealth, never, NatsBroker | CatalogOutbox> {
  return Layer.effect(
    OutboxHealth,
    Effect.gen(function* () {
      const service = yield* NatsBroker;
      const outbox = yield* CatalogOutbox;
      return yield* outboxWorker(service, options, {
        pending: () => outbox.listPending(16),
        publish: (row) =>
          publishNotification(service, options, row).pipe(
            Effect.andThen(() => outbox.markPublished(row.id))
          ),
        describe: (row) => ({
          'event.id': row.id,
          'event.source': 'https://wallpaperdb/media',
          'event.causation_id': row.causationId,
          'event.causation_source': row.causationSource,
          'wallpaper.id': row.variant.wallpaperId,
          ...(row.correlationId ? { 'event.correlation_id': row.correlationId } : {}),
        }),
      });
    })
  );
}
