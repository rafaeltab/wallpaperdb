import {
  ProfileCreatedEventSchema,
  ProfileDeletedEventSchema,
  ProfileUpdatedEventSchema,
} from '@wallpaperdb/events/schemas';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { context, propagation, trace } from '@opentelemetry/api';
import { eq } from 'drizzle-orm';
import { Clock, Data, Effect, Exit, Layer, Metric } from 'effect';
import { headers } from 'nats';
import { outboxEvents } from '../../db/schema.js';
import { MaintenanceFailure, ProfileEvents } from '../../capabilities/maintenance/index.js';
import { Database, databaseDiagnostic } from '../database/index.js';
import { broker, EventsBroker } from './broker.js';

class ProfileEventEncodingError extends Data.TaggedError('ProfileEventEncodingError')<{
  readonly message: string;
}> {}

function normalizeStoredPayload(payload: unknown): unknown {
  if (
    typeof payload === 'object' &&
    payload !== null &&
    'change' in payload &&
    typeof payload.change === 'object' &&
    payload.change !== null &&
    'type' in payload.change &&
    payload.change.type === 'picture-changed' &&
    'asset' in payload.change &&
    payload.change.asset !== null
  )
    return { ...payload, change: { ...payload.change, asset: null } };
  return payload;
}

function decodeRecordedProfileEvent(
  stored: typeof outboxEvents.$inferSelect | undefined,
  eventId: string
) {
  const parsed =
    stored?.subject === 'profile.created'
      ? ProfileCreatedEventSchema.safeParse({ change: { type: 'created' }, ...stored.payload })
      : stored?.subject === 'profile.deleted'
        ? ProfileDeletedEventSchema.safeParse(stored.payload)
        : ProfileUpdatedEventSchema.safeParse(normalizeStoredPayload(stored?.payload));
  if (
    !parsed.success ||
    parsed.data.eventId !== eventId ||
    parsed.data.eventType !== stored?.subject ||
    parsed.data.profile.id !== stored.aggregateId
  )
    return undefined;
  return { event: parsed.data, stored };
}

export const eventPublisherLayer = () =>
  Layer.effect(
    ProfileEvents,
    Effect.gen(function* () {
      const database = yield* Database;
      const service = yield* EventsBroker;
      return ProfileEvents.of({
        publish: Effect.fn('profiles.events.publish')(function* (eventId: string) {
          const row = yield* Effect.tryPromise({
            try: (signal) =>
              database.run(
                (db) => db.query.outboxEvents.findFirst({ where: eq(outboxEvents.id, eventId) }),
                signal
              ),
            catch: (cause) =>
              new MaintenanceFailure({ operation: 'read-event', cause: databaseDiagnostic(cause) }),
          }).pipe(
            Effect.tapError((failure) =>
              Effect.logError('Profile outbox read failed', {
                operation: failure.operation,
                cause: failure.cause,
                'event.id': eventId,
              })
            )
          );
          const decoded = decodeRecordedProfileEvent(row, eventId);
          if (!decoded)
            return yield* Effect.fail(
              new MaintenanceFailure({
                operation: 'decode-event',
                cause: new ProfileEventEncodingError({
                  message: 'Invalid recorded Profile event',
                }),
              })
            ).pipe(
              Effect.tapError((failure) =>
                Effect.logError('Recorded Profile event is invalid', {
                  'event.id': eventId,
                  cause: failure.cause,
                })
              )
            );
          const { stored, event } = decoded;
          const metadata = headers();
          for (const [key, value] of Object.entries({
            'content-type': 'application/json',
            'ce-specversion': '1.0',
            'ce-source': 'https://wallpaperdb/user',
            'ce-id': event.eventId,
            'ce-type': event.eventType,
            'ce-time': event.timestamp,
            ...(stored.traceParent ? { traceparent: stored.traceParent } : {}),
            ...(stored.traceState ? { tracestate: stored.traceState } : {}),
          }))
            metadata.set(key, value);
          yield* Effect.annotateCurrentSpan({
            'event.id': eventId,
            'event.source': 'https://wallpaperdb/user',
            'profile.id': event.profile.id,
          });
          const parent = trace.getSpanContext(
            propagation.extract(context.active(), {
              traceparent: stored.traceParent,
              tracestate: stored.traceState,
            })
          );
          const started = yield* Clock.currentTimeMillis;
          const publish = broker('publish-profile-event', () =>
            service.client.publish(event.eventType, JSON.stringify(event), {
              headers: metadata,
              msgID: JSON.stringify(['https://wallpaperdb/user', eventId]),
              expect: { streamName: 'PROFILE' },
              timeout: 5000,
            })
          ).pipe(
            Effect.onExit((exit) =>
              Effect.gen(function* () {
                const duration = (yield* Clock.currentTimeMillis) - started;
                const status = Exit.isSuccess(exit) ? 'success' : 'error';
                yield* Effect.annotateCurrentSpan({
                  'event.duration_ms': duration,
                  'event.outcome': status,
                });
                yield* Effect.logInfo('Profile event publication finished', {
                  'event.id': eventId,
                  'event.outcome': status,
                  'event.duration_ms': duration,
                });
                yield* Metric.update(
                  Metric.counter('events.published.total', {
                    incremental: true,
                    attributes: { 'event.type': event.eventType, status },
                  }),
                  1
                );
                yield* Metric.update(
                  Metric.histogram('events.publish_duration_ms', {
                    boundaries: [1, 10, 100, 1000, 5000],
                    attributes: { 'event.type': event.eventType },
                  }),
                  duration
                );
              })
            ),
            Effect.withSpan('profiles.events.publish-recorded')
          );
          yield* parent ? publish.pipe(OtelTracer.withSpanContext(parent)) : publish;
        }),
      });
    })
  );
