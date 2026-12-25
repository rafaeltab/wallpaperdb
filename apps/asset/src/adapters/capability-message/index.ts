import {
  ASSET_CAPABILITIES_MAX_BYTES,
  ASSET_CAPABILITIES_SUBJECT,
  AssetCapabilitiesCloudEventSchema,
} from '@wallpaperdb/events/schemas';
import {
  type CapabilityAnnouncement,
  largestSnapshot,
} from '../../capabilities/announcements/index.js';

// Startup configuration loads this module before telemetry, so it must not load the NATS client.
export const capabilitiesSource = 'https://wallpaperdb/asset';

/** Encodes the whole message, headers included, or explains why it can never be published. */
export function encodeCapabilities(announcement: CapabilityAnnouncement, stream: string) {
  const { id, context } = announcement;
  const event = AssetCapabilitiesCloudEventSchema.safeParse({
    specversion: '1.0',
    source: capabilitiesSource,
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
  const headers: [name: string, value: string][] = [
    ['content-type', 'application/cloudevents+json'],
    ['Nats-Msg-Id', JSON.stringify([capabilitiesSource, id])],
    ['Nats-Expected-Stream', stream],
  ];
  for (const name of ['traceparent', 'tracestate'] as const) {
    const value = context?.[name];
    // NATS refuses a header with a line break, which must not hold back the snapshot.
    if (value && /^[ -~]+$/.test(value)) headers.push([name, value]);
  }
  const data = new TextEncoder().encode(JSON.stringify(event.data));
  const wire = headers.map(([name, value]) => `${name}: ${value}\r\n`).join('');
  const bytes = data.byteLength + Buffer.byteLength(`NATS/1.0\r\n${wire}\r\n`);
  return bytes > ASSET_CAPABILITIES_MAX_BYTES
    ? ({ kind: 'unpublishable', cause: `${bytes} bytes exceed the message limit` } as const)
    : ({ kind: 'message', data, headers, bytes } as const);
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
