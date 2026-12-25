import { reconcileEventMetadata, type CloudEventMetadata } from '@wallpaperdb/events/envelope';
import {
  ASSET_CAPABILITIES_SUBJECT,
  AssetCapabilitiesCloudEventSchema,
  type AssetCapabilities,
  WALLPAPER_DELETED_SUBJECT,
  WallpaperDeletedSchema,
  WallpaperPublishedSchema,
} from '@wallpaperdb/events/schemas';
import { Option } from 'effect';
import type { MsgHdrs } from 'nats';
import { z } from 'zod';
import type { AssetPictureCapabilities } from '../../capabilities/maintenance/index.js';
import type { ProfilePictureHdr } from '../../capabilities/profile/index.js';

const decode = Option.liftThrowable((bytes: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
);
const envelope = z.object({
  specversion: z.literal('1.0'),
  source: z.string().url(),
  id: z.string().min(1),
  type: z.literal('wallpaper.published'),
  time: z.string().datetime(),
  correlationid: z.string().min(1).optional(),
  causationid: z.string().min(1).optional(),
  causationsource: z.string().min(1).optional(),
});
const structuredPublication = envelope.extend({
  datacontenttype: z.literal('application/json'),
  data: WallpaperPublishedSchema,
});
const capabilitiesEnvelope = envelope.extend({
  type: z.literal(ASSET_CAPABILITIES_SUBJECT),
});
const deletionEnvelope = envelope.extend({ type: z.literal(WALLPAPER_DELETED_SUBJECT) });
const structuredDeletion = deletionEnvelope.extend({
  datacontenttype: z.literal('application/json'),
  data: WallpaperDeletedSchema,
});
function wallpaperAttributes(
  eventId: string,
  wallpaperId: string,
  metadata: CloudEventMetadata | undefined
) {
  return {
    'event.id': eventId,
    'event.source': metadata?.source ?? 'wallpaperdb/wallpaper',
    'wallpaper.id': wallpaperId,
    ...(metadata?.correlationid ? { 'event.correlation_id': metadata.correlationid } : {}),
    ...(metadata?.causationid ? { 'event.causation_id': metadata.causationid } : {}),
  };
}

export function translateOwnership(subject: string, bytes: Uint8Array, headers?: MsgHdrs) {
  if (subject === 'wallpaper.published') return translatePublication(bytes, headers);
  if (subject === WALLPAPER_DELETED_SUBJECT) return translateDeletion(bytes, headers);
  if (subject === ASSET_CAPABILITIES_SUBJECT) return translateAssetCapabilities(bytes, headers);
  return { kind: 'invalid', reason: 'validation_error' } as const;
}

/** Reads an event that exists only as a CloudEvent, reconciled with its headers. */
function structured<A extends { id: string; type: string; time: string }>(
  bytes: Uint8Array,
  headers: MsgHdrs | undefined,
  schema: z.ZodType<A, z.ZodTypeDef, unknown>,
  metadataSchema: typeof envelope | typeof deletionEnvelope
) {
  const raw = decode(bytes);
  if (Option.isNone(raw)) return { kind: 'invalid', reason: 'parse_error' } as const;
  const parsed = schema.safeParse(raw.value);
  if (!parsed.success) return { kind: 'invalid', reason: 'validation_error' } as const;
  const event = parsed.data;
  const metadata = reconcileEventMetadata(
    raw.value,
    headers,
    { eventId: event.id, eventType: event.type, timestamp: event.time },
    (value) => metadataSchema.safeParse(value).data
  );
  if (!metadata.valid) return { kind: 'invalid', reason: 'validation_error' } as const;
  return { kind: 'event', event, metadata: metadata.value } as const;
}

function translatePublication(bytes: Uint8Array, headers?: MsgHdrs) {
  const read = structured(bytes, headers, structuredPublication, envelope);
  if (read.kind === 'invalid') return read;
  const { id, data } = read.event;
  return {
    kind: 'ownership' as const,
    ownership: { wallpaperId: data.wallpaperId, profileId: data.contributorId },
    attributes: wallpaperAttributes(id, data.wallpaperId, read.metadata),
  };
}

function translateDeletion(bytes: Uint8Array, headers?: MsgHdrs) {
  const read = structured(bytes, headers, structuredDeletion, deletionEnvelope);
  if (read.kind === 'invalid') return read;
  const { id, data } = read.event;
  return {
    kind: 'deletion' as const,
    wallpaperId: data.wallpaperId,
    attributes: wallpaperAttributes(id, data.wallpaperId, read.metadata),
  };
}

function qualifiedHdrRow(
  row: AssetCapabilities['capabilities'][number],
  motion: ProfilePictureHdr['motion']
): ProfilePictureHdr | null {
  if (row.kind !== 'qualified' || row.range !== 'hdr' || row.motion !== motion) return null;
  if (row.format === 'gif' || row.gamut === null) return null;
  if (!row.coverage.some(({ limitsIndex }) => limitsIndex !== null)) return null;
  return { format: row.format, motion, gamut: row.gamut };
}

function pictureHdrFromSnapshot(snapshot: AssetCapabilities): ProfilePictureHdr | null {
  if (snapshot.terminal) return null;
  const motion = snapshot.capabilities.some((row) => row.motion === 'animated')
    ? 'animated'
    : 'static';
  for (const row of snapshot.capabilities) {
    const hdr = qualifiedHdrRow(row, motion);
    if (hdr) return hdr;
  }
  return null;
}

function capabilityAttributes(
  eventId: string,
  assetId: string,
  source: string,
  metadata: CloudEventMetadata | undefined
) {
  return {
    'event.id': eventId,
    'event.source': metadata?.source ?? source,
    'asset.id': assetId,
    ...(metadata?.correlationid ? { 'event.correlation_id': metadata.correlationid } : {}),
    ...(metadata?.causationid ? { 'event.causation_id': metadata.causationid } : {}),
  };
}

function translateAssetCapabilities(bytes: Uint8Array, headers?: MsgHdrs) {
  const raw = decode(bytes);
  if (Option.isNone(raw)) return { kind: 'invalid', reason: 'parse_error' } as const;
  const parsed = AssetCapabilitiesCloudEventSchema.safeParse(raw.value);
  if (!parsed.success) return { kind: 'invalid', reason: 'validation_error' } as const;
  const external = parsed.data;
  const metadata = reconcileEventMetadata(
    raw.value,
    headers,
    { eventId: external.id, eventType: external.type, timestamp: external.time },
    (value) => capabilitiesEnvelope.safeParse(value).data
  );
  if (!metadata.valid) return { kind: 'invalid', reason: 'validation_error' } as const;
  const capabilities: AssetPictureCapabilities = {
    assetId: external.data.assetId,
    revision: BigInt(external.data.revision),
    terminal: external.data.terminal,
    hdr: pictureHdrFromSnapshot(external.data),
  };
  return {
    kind: 'asset-capabilities' as const,
    capabilities,
    attributes: capabilityAttributes(
      external.id,
      external.data.assetId,
      external.source,
      metadata.value
    ),
  };
}
