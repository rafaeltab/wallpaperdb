import { reconcileEventMetadata, type CloudEventMetadata } from '@wallpaperdb/events/envelope';
import {
  ASSET_CAPABILITIES_SUBJECT,
  AssetCapabilitiesCloudEventSchema,
  type AssetCapabilities,
  WallpaperUploadedCloudEventSchema,
  WallpaperUploadedEventSchema,
  WallpaperPublishedSchema,
} from '@wallpaperdb/events/schemas';
import { Option, Predicate } from 'effect';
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
  type: z.literal('wallpaper.uploaded'),
  time: z.string().datetime(),
  correlationid: z.string().min(1).optional(),
  causationid: z.string().min(1).optional(),
  causationsource: z.string().min(1).optional(),
});
const structuredEnvelope = WallpaperUploadedCloudEventSchema.extend({
  causationsource: envelope.shape.causationsource,
});
const publicationEnvelope = envelope.extend({
  type: z.literal('wallpaper.published'),
});
const structuredPublication = publicationEnvelope.extend({
  datacontenttype: z.literal('application/json'),
  data: WallpaperPublishedSchema,
});
const capabilitiesEnvelope = envelope.extend({
  type: z.literal(ASSET_CAPABILITIES_SUBJECT),
});
function ownershipAttributes(
  eventId: string,
  wallpaperId: string,
  metadata: CloudEventMetadata | undefined
) {
  return {
    'event.id': eventId,
    'event.source': metadata?.source ?? 'wallpaperdb/ingestor',
    'wallpaper.id': wallpaperId,
    ...(metadata?.correlationid ? { 'event.correlation_id': metadata.correlationid } : {}),
    ...(metadata?.causationid ? { 'event.causation_id': metadata.causationid } : {}),
  };
}

export function translateOwnership(subject: string, bytes: Uint8Array, headers?: MsgHdrs) {
  if (subject === 'wallpaper.published') return translatePublication(bytes, headers);
  if (subject === ASSET_CAPABILITIES_SUBJECT) return translateAssetCapabilities(bytes, headers);
  if (subject !== 'wallpaper.uploaded')
    return { kind: 'invalid', reason: 'validation_error' } as const;
  const raw = decode(bytes);
  if (Option.isNone(raw)) return { kind: 'invalid', reason: 'parse_error' } as const;
  const parsed = WallpaperUploadedEventSchema.safeParse(raw.value);
  if (!parsed.success) return { kind: 'invalid', reason: 'validation_error' } as const;
  const external = parsed.data;
  if (
    Predicate.hasProperty(raw.value, 'specversion') &&
    !structuredEnvelope.safeParse(raw.value).success
  )
    return { kind: 'invalid', reason: 'validation_error' } as const;
  const metadata = reconcileEventMetadata(
    raw.value,
    headers,
    external,
    (value) => envelope.safeParse(value).data
  );
  if (!metadata.valid) return { kind: 'invalid', reason: 'validation_error' } as const;
  return {
    kind: 'ownership' as const,
    ownership: { wallpaperId: external.wallpaper.id, profileId: external.wallpaper.userId },
    attributes: ownershipAttributes(external.eventId, external.wallpaper.id, metadata.value),
  };
}

function translatePublication(bytes: Uint8Array, headers?: MsgHdrs) {
  const raw = decode(bytes);
  if (Option.isNone(raw)) return { kind: 'invalid', reason: 'parse_error' } as const;
  const parsed = structuredPublication.safeParse(raw.value);
  if (!parsed.success) return { kind: 'invalid', reason: 'validation_error' } as const;
  const external = parsed.data;
  const metadata = reconcileEventMetadata(
    raw.value,
    headers,
    { eventId: external.id, eventType: external.type, timestamp: external.time },
    (value) => publicationEnvelope.safeParse(value).data
  );
  if (!metadata.valid) return { kind: 'invalid', reason: 'validation_error' } as const;
  return {
    kind: 'ownership' as const,
    ownership: { wallpaperId: external.data.wallpaperId, profileId: external.data.contributorId },
    attributes: ownershipAttributes(external.id, external.data.wallpaperId, metadata.value),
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

/** Compact qualified HDR facts matching the picture's own motion, or null for SDR/unqualified. */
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
