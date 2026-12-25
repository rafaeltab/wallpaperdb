import { ASSET_CAPABILITIES_SUBJECT } from '@wallpaperdb/events/schemas';
import { Context, Effect, Layer } from 'effect';
import { headers, NatsError } from 'nats';
import {
  AnnouncementOutbox,
  type CapabilityAnnouncement,
} from '../../capabilities/announcements/index.js';
import { capabilitiesSource, encodeCapabilities } from '../capability-message/index.js';
import { observeWorkflow } from '../telemetry/index.js';
import { broker, NatsBroker, type NatsEventsOptions } from './broker.js';
import { outboxWorker, type OutboxWorkerHealth } from './outbox-worker.js';

export const CapabilityPublisherHealth = Context.Service<OutboxWorkerHealth>(
  'wallpaperdb.asset.events.CapabilityPublisherHealth'
);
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
  if (encoded.kind === 'unpublishable') return encoded;
  const metadata = headers();
  for (const [name, value] of encoded.headers) metadata.set(name, value);
  return yield* broker('publish-capabilities', () =>
    service.client
      .publish(ASSET_CAPABILITIES_SUBJECT, encoded.data, {
        headers: metadata,
        timeout: 5000,
      })
      .then(
        () => ({ kind: 'published' }) as const,
        (cause: unknown) => {
          if (exceedsBroker(cause)) return { kind: 'unpublishable', cause } as const;
          throw cause;
        }
      )
  );
});
const batch = 16;
const describe = ({ id, snapshot, context }: CapabilityAnnouncement) => ({
  'event.id': id,
  'event.source': capabilitiesSource,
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
      const settle = Effect.fnUntraced(function* (announcement: CapabilityAnnouncement) {
        const outcome = yield* publish(service, options.stream, announcement);
        if (outcome.kind === 'published') yield* outbox.published(announcement.id);
        else {
          yield* Effect.logError('Capability snapshot cannot be published', {
            cause: outcome.cause,
          });
          yield* outbox.quarantine(announcement.id);
        }
        return outcome.kind;
      });
      return yield* outboxWorker(service, options, {
        pending: () => outbox.pending(batch),
        batch,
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
