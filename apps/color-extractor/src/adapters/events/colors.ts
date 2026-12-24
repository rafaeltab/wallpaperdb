import { createHash } from 'node:crypto';
import * as OtelTracer from '@effect/opentelemetry/OtelTracer';
import { recordCounter, recordHistogram } from '@wallpaperdb/telemetry';
import {
  COLOR_ANCHORS_SHA256,
  COLOR_REFERENCE_COMMIT,
  WallpaperColorsExtractedCloudEventSchema,
} from '@wallpaperdb/events';
import { context, propagation, trace } from '@opentelemetry/api';
import { Clock, Data, Effect, Exit, Option, type Semaphore } from 'effect';
import { headers, type JetStreamClient } from 'nats';
import type { SourceColorEvents } from '../../capabilities/analysis/index.js';
import {
  ExtractionUnavailable,
  type ColorEvents,
  type MeasuredImage,
} from '../../capabilities/extraction/index.js';
import { broker } from './broker-operation.js';

class ColorEventBudgetError extends Data.TaggedError('ColorEventBudgetError')<{
  readonly message: string;
}> {}
const source = 'https://wallpaperdb/color-extractor';
interface Occurrence {
  readonly timestamp: string;
  readonly correlationId?: string;
  readonly occurrence: { readonly source: string; readonly id: string };
}
const rejected = (operation: string, cause: unknown) =>
  Effect.fail(new ExtractionUnavailable({ operation, cause })).pipe(
    Effect.tapError((error) =>
      Effect.logError('Color measurement publication rejected', {
        operation: error.operation,
        cause: error.cause,
      })
    )
  );

/** Publishes measurements of uploads and of Asset Sources with stable, separate identities. */
export function colorEvents(
  client: JetStreamClient,
  stream: string,
  permits: Semaphore.Semaphore
): { readonly uploads: ColorEvents; readonly sources: SourceColorEvents } {
  const publish = Effect.fn('colors.events.publish')(function* (
    identity: readonly [string, string],
    cause: Occurrence,
    subject: Readonly<Record<string, unknown>>,
    { measurements, originalSha256 }: MeasuredImage
  ) {
    const id = createHash('sha256')
      .update(JSON.stringify(['colors-extracted', measurements.version, ...identity]))
      .digest('hex');
    const parsed = WallpaperColorsExtractedCloudEventSchema.safeParse({
      specversion: '1.0',
      source,
      id,
      type: 'wallpaper.colors.extracted',
      time: cause.timestamp,
      datacontenttype: 'application/json',
      correlationid: cause.correlationId,
      causationid: cause.occurrence.id,
      causationsource: cause.occurrence.source,
      data: {
        ...subject,
        provenance: {
          referenceCommit: COLOR_REFERENCE_COMMIT,
          anchorsSha256: COLOR_ANCHORS_SHA256,
          originalSha256,
        },
        measurements,
      },
    });
    if (!parsed.success) return yield* rejected('validate-colors', parsed.error);
    const carrier: Record<string, string> = {};
    const span = yield* OtelTracer.currentOtelSpan.pipe(Effect.option);
    propagation.inject(
      Option.isSome(span) ? trace.setSpan(context.active(), span.value) : context.active(),
      carrier
    );
    const metadata = headers();
    for (const [key, value] of Object.entries(carrier)) metadata.set(key, value);
    metadata.set('content-type', 'application/cloudevents+json');
    const messageId = JSON.stringify([source, id]);
    metadata.set('Nats-Msg-Id', messageId);
    metadata.set('Nats-Expected-Stream', stream);
    const payload = JSON.stringify(parsed.data);
    if (Buffer.byteLength(payload) + Buffer.byteLength(metadata.toString()) > 64 * 1024)
      return yield* rejected(
        'encode-colors',
        new ColorEventBudgetError({
          message: 'Measurement event exceeds the 64 KiB source-message budget',
        })
      );
    const started = yield* Clock.currentTimeMillis;
    yield* permits.withPermits(1)(
      broker('publish-colors', () =>
        client.publish('wallpaper.colors.extracted', payload, {
          headers: metadata,
          msgID: messageId,
          expect: { streamName: stream },
          timeout: 5000,
        })
      ).pipe(
        Effect.onExit((exit) =>
          Effect.gen(function* () {
            const duration = (yield* Clock.currentTimeMillis) - started;
            yield* Effect.sync(() => {
              const attributes = { 'event.type': 'wallpaper.colors.extracted' };
              recordCounter('events.published.total', 1, {
                ...attributes,
                status: Exit.isSuccess(exit) ? 'success' : 'error',
              });
              recordHistogram('events.publish_duration_ms', duration, attributes);
            }).pipe(Effect.catchCause(() => Effect.void));
          })
        ),
        Effect.uninterruptible
      )
    );
  });
  return {
    uploads: {
      publish: ({ input, ...measured }) =>
        publish(
          [input.occurrence.source, input.occurrence.id],
          input,
          {
            schemaVersion: 1,
            wallpaperId: input.wallpaperId,
            original: {
              owner: 'ingestor',
              id: 'owner' in input.storage ? input.storage.id : input.wallpaperId,
            },
          },
          measured
        ),
    },
    sources: {
      // The measured Source names the event, so any redelivery repeats the same occurrence.
      publish: (request, measured) =>
        publish(
          [request.assetId, request.sourceId],
          request,
          { schemaVersion: 2, assetId: request.assetId, sourceId: request.sourceId },
          measured
        ),
    },
  };
}
