import {
  ASSET_CAPABILITIES_MAX_BYTES,
  ASSET_CAPABILITIES_SUBJECT,
  AssetCapabilitiesCloudEventSchema,
} from '@wallpaperdb/events/schemas';
import { Context, Effect, Layer } from 'effect';
import { headers, NatsError } from 'nats';
import {
  AnnouncementOutbox,
  type CapabilityAnnouncement,
  largestSnapshot,
} from '../../capabilities/announcements/index.js';
import { observeWorkflow } from '../telemetry/index.js';
import { broker, BrokerFailure, NatsBroker, type NatsEventsOptions } from './broker.js';
import { outboxWorker, type OutboxWorkerHealth } from './outbox-worker.js';

export const CapabilityPublisherHealth = Context.Service<OutboxWorkerHealth>(
  'wallpaperdb.asset.events.CapabilityPublisherHealth'
);
const source = 'https://wallpaperdb/asset';

/** Encodes the whole message, headers included, or explains why it can never be published. */
export function encodeCapabilities(announcement: CapabilityAnnouncement, stream: string) {
  const { id, context } = announcement;
  const event = AssetCapabilitiesCloudEventSchema.safeParse({
    specversion: '1.0',
    source,
    id,
    type: ASSET_CAPABILITIES_SUBJECT,
    time: announcement.announcedAt,
    datacontenttype: 'application/json',
    correlationid: context?.correlationId,
    causationid: context?.occurrence.id,
    causationsource: context?.occurrence.source,
    traceparent: context?.traceparent,
    tracestate: context?.tracestate,
    data: announcement.snapshot,
  });
  if (!event.success) return { kind: 'unpublishable', cause: event.error } as const;
  const metadata = headers();
  metadata.set('content-type', 'application/cloudevents+json');
  for (const name of ['traceparent', 'tracestate'] as const) {
    const value = context?.[name];
    // NATS refuses a header with a line break, which must not hold back the snapshot.
    if (value && /^[ -~]+$/.test(value)) metadata.set(name, value);
  }
  metadata.set('Nats-Msg-Id', JSON.stringify([source, id]));
  metadata.set('Nats-Expected-Stream', stream);
  const data = new TextEncoder().encode(JSON.stringify(event.data));
  const bytes = data.byteLength + Buffer.byteLength(metadata.toString());
  return bytes > ASSET_CAPABILITIES_MAX_BYTES
    ? ({ kind: 'unpublishable', cause: `${bytes} bytes exceed the message limit` } as const)
    : ({ kind: 'message', data, headers: metadata, bytes } as const);
}

/** The largest message an Asset could announce, with every bounded field at its worst encoding. */
export const largestCapabilitiesMessage = (policy: Parameters<typeof largestSnapshot>[0]) => {
  // One control byte takes six bytes of JSON, and header values repeat printable ones.
  const escaped = (bytes: number) => '\u0001'.repeat(bytes);
  return encodeCapabilities(
    {
      id: 'i'.repeat(128),
      applicationId: 'any',
      announcedAt: '2026-12-25T00:00:00.000Z',
      snapshot: largestSnapshot(policy),
      context: {
        occurrence: { id: escaped(128), source: escaped(256) },
        correlationId: escaped(256),
        traceparent: 't'.repeat(128),
        tracestate: 't'.repeat(512),
      },
    },
    'ASSET'
  );
};

/** The broker's own size limits. Retrying an unchanged message cannot pass them. */
const exceedsBroker = (cause: unknown) =>
  cause instanceof NatsError &&
  (cause.code === 'MAX_PAYLOAD_EXCEEDED' || cause.api_error?.err_code === 10054);

const publish = Effect.fn('asset.events.publish-capabilities')(function* (
  service: NatsBroker,
  stream: string,
  announcement: CapabilityAnnouncement
) {
  const encoded = encodeCapabilities(announcement, stream);
  if (encoded.kind === 'unpublishable')
    return yield* new BrokerFailure({ operation: 'encode-capabilities', cause: encoded.cause });
  yield* broker('publish-capabilities', () =>
    service.client.publish(ASSET_CAPABILITIES_SUBJECT, encoded.data, {
      headers: encoded.headers,
      timeout: 5000,
    })
  );
  return 'published' as const;
});
const describe = ({ id, snapshot, context }: CapabilityAnnouncement) => ({
  'event.id': id,
  'event.source': source,
  'event.type': ASSET_CAPABILITIES_SUBJECT,
  'asset.id': snapshot.assetId,
  'asset.delivery_revision': snapshot.revision,
  ...(context
    ? {
        'event.causation_id': context.occurrence.id,
        'event.causation_source': context.occurrence.source,
      }
    : {}),
  ...(context?.correlationId ? { 'event.correlation_id': context.correlationId } : {}),
});

/** Offers each committed snapshot until the broker confirms storage. A snapshot that can never
 * be published leaves the outbox's way and waits for an operator. */
export function capabilityPublisherLayer(
  options: Pick<NatsEventsOptions, 'stream' | 'outboxPollMs' | 'shutdownTimeoutMs'>
) {
  return Layer.effect(
    CapabilityPublisherHealth,
    Effect.gen(function* () {
      const service = yield* NatsBroker;
      const outbox = yield* AnnouncementOutbox;
      const setAside = ({ id }: CapabilityAnnouncement, { operation, cause }: BrokerFailure) =>
        Effect.logError('Capability snapshot cannot be published', { operation, cause }).pipe(
          Effect.andThen(outbox.quarantine(id)),
          Effect.as('quarantined' as const)
        );
      const settle = (announcement: CapabilityAnnouncement) =>
        publish(service, options.stream, announcement).pipe(
          Effect.tap(() => outbox.published(announcement.id)),
          Effect.catchIf(
            (failure): failure is BrokerFailure =>
              failure instanceof BrokerFailure &&
              (failure.operation === 'encode-capabilities' || exceedsBroker(failure.cause)),
            (failure) => setAside(announcement, failure)
          )
        );
      return yield* outboxWorker(service, options, {
        pending: () => outbox.pending(16),
        publish: (announcement) =>
          observeWorkflow(
            'asset.events.publish',
            announcement.context,
            describe(announcement),
            settle(announcement)
          ).pipe(Effect.asVoid),
        describe,
      });
    })
  );
}
