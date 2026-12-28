import { createHash } from 'node:crypto';
import {
  COLOR_ANCHORS_SHA256,
  COLOR_CUTOFFS,
  COLOR_FEATURE_NAMES,
  COLOR_REFERENCE_COMMIT,
  ColorMeasurementsSchema,
} from '@wallpaperdb/events';
import { headers, type MsgHdrs } from 'nats';
import type { ColorDescriptor, Profile } from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { type AssetDeliveryCapabilities, emptyDelivery, originalOnlyDelivery } from './assets.js';
import { DEFAULT_TIMESTAMP } from './catalogue.js';
import reference from './color-reference.js';

export interface EventOccurrenceOptions {
  readonly occurredAt?: string;
  readonly eventId?: string;
  readonly source?: string;
}

export interface PublishWallpaperOptions extends EventOccurrenceOptions {
  readonly profileId?: string;
  readonly assetId?: string;
  readonly sourceId?: string;
  readonly version?: number;
}

export interface DeleteWallpaperOptions extends EventOccurrenceOptions {
  readonly assetId?: string;
}

export interface MeasureColorsOptions extends EventOccurrenceOptions {
  readonly name?: string;
  readonly revision?: number;
  readonly descriptor?: ColorDescriptor;
}

/** Deterministic, bounded, and unambiguous across arbitrary fact components. */
function defaultEventId(kind: string, parts: readonly (string | number)[], occurredAt: string) {
  const digest = createHash('sha256')
    .update(JSON.stringify([kind, ...parts, occurredAt]))
    .digest('hex')
    .slice(0, 32);
  return `${kind}-${digest}`;
}

/** The default ID commits to the whole fact, so only a redelivery repeats one. */
function occurrenceOf(
  source: string,
  kind: string,
  parts: readonly (string | number)[],
  options: EventOccurrenceOptions
) {
  const occurredAt = options.occurredAt ?? DEFAULT_TIMESTAMP;
  return {
    source: options.source ?? source,
    id: options.eventId ?? defaultEventId(kind, parts, occurredAt),
    occurredAt,
  };
}

export function buildWallpaperPublished(
  wallpaperId: string,
  options: PublishWallpaperOptions = {}
): Extract<ProjectionChange, { _tag: 'WallpaperPublished' }> {
  const version = options.version ?? 1;
  return {
    _tag: 'WallpaperPublished',
    wallpaperId,
    version,
    profileId: options.profileId ?? `owner-${wallpaperId}`,
    assetId: options.assetId ?? `asset-${wallpaperId}`,
    sourceId: options.sourceId ?? `source-${wallpaperId}`,
    occurrence: occurrenceOf(
      'https://wallpaperdb/wallpaper',
      'wallpaper-published',
      [wallpaperId, version],
      options
    ),
  };
}

export function wallpaperDeletedEventId(
  wallpaperId: string,
  options: EventOccurrenceOptions & { readonly version?: number } = {}
): string {
  const version = options.version ?? 2;
  return (
    options.eventId ??
    defaultEventId(
      'wallpaper-deleted',
      [wallpaperId, version],
      options.occurredAt ?? DEFAULT_TIMESTAMP
    )
  );
}

export function buildWallpaperDeleted(
  wallpaperId: string,
  options: DeleteWallpaperOptions = {}
): Extract<ProjectionChange, { _tag: 'WallpaperDeleted' }> {
  const occurredAt = options.occurredAt ?? DEFAULT_TIMESTAMP;
  return {
    _tag: 'WallpaperDeleted',
    wallpaperId,
    assetId: options.assetId ?? `asset-${wallpaperId}`,
    occurrence: {
      source: options.source ?? 'https://wallpaperdb/wallpaper',
      id: wallpaperDeletedEventId(wallpaperId, { ...options, occurredAt, version: 2 }),
      occurredAt,
    },
  };
}

export function buildAssetCapabilitiesAnnounced(
  assetId: string,
  revision: string,
  delivery: AssetDeliveryCapabilities | 'terminal' = originalOnlyDelivery,
  options: EventOccurrenceOptions = {}
): Extract<ProjectionChange, { _tag: 'AssetCapabilitiesAnnounced' }> {
  const terminal = delivery === 'terminal';
  return {
    _tag: 'AssetCapabilitiesAnnounced',
    snapshot: { assetId, revision, terminal, ...(terminal ? emptyDelivery : delivery) },
    occurrence: occurrenceOf(
      'https://wallpaperdb/asset',
      terminal ? 'asset-capabilities-ended' : 'asset-capabilities-announced',
      [assetId, revision],
      options
    ),
  };
}

export function buildAssetColorsMeasured(
  assetId: string,
  sourceId: string,
  options: MeasureColorsOptions = {}
): Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }> {
  const colorName = options.name ?? 'red';
  const revision = options.revision ?? 1;
  const fixture = reference.cases.find((value) => value.name === colorName);
  if (!fixture) throw new Error(`Unknown color fixture: ${colorName}`);
  return {
    _tag: 'AssetColorsMeasured',
    assetId,
    sourceId,
    revision,
    occurrence: occurrenceOf(
      'https://wallpaperdb/color-extractor',
      'asset-colors-measured',
      [assetId, sourceId, colorName, revision],
      options
    ),
    descriptor: options.descriptor ?? fixture.descriptor,
    provenance: {
      referenceCommit: COLOR_REFERENCE_COMMIT,
      anchorsSha256: COLOR_ANCHORS_SHA256,
      originalSha256: 'a'.repeat(64),
    },
  };
}

export function buildProfilePublished(
  profile: Profile,
  options: EventOccurrenceOptions = {}
): Extract<ProjectionChange, { _tag: 'ProfilePublished' }> {
  return {
    _tag: 'ProfilePublished',
    profile,
    occurrence: occurrenceOf(
      'wallpaperdb/profile',
      'profile-published',
      [profile.id, profile.version],
      options
    ),
  };
}

export function buildProfileDeleted(
  profileId: string,
  version: number,
  options: EventOccurrenceOptions = {}
): Extract<ProjectionChange, { _tag: 'ProfileDeleted' }> {
  return {
    _tag: 'ProfileDeleted',
    profileId,
    version,
    occurrence: occurrenceOf(
      'wallpaperdb/profile',
      'profile-deleted',
      [profileId, version],
      options
    ),
  };
}

export function emptyColorMeasurements() {
  return ColorMeasurementsSchema.parse({
    version: 'shade-hue-256-v1',
    sampleCount: 16384,
    layers: COLOR_CUTOFFS.map((cutoff) => ({
      cutoff,
      coverage: Array(256).fill(0),
      quality: Array(256).fill(0),
    })),
    named: Object.fromEntries(
      COLOR_FEATURE_NAMES.map((name) => [name, { coverage: 0, quality: 0 }])
    ),
  });
}

export function buildCloudEvent<T extends object>(options: {
  source: string;
  id: string;
  type: string;
  data: T;
  time?: string;
  datacontenttype?: string;
  correlationid?: string;
  causationid?: string;
  causationsource?: string;
}) {
  return {
    specversion: '1.0' as const,
    source: options.source,
    id: options.id,
    type: options.type,
    time: options.time ?? DEFAULT_TIMESTAMP,
    ...(options.datacontenttype !== undefined ? { datacontenttype: options.datacontenttype } : {}),
    ...(options.correlationid !== undefined ? { correlationid: options.correlationid } : {}),
    ...(options.causationid !== undefined ? { causationid: options.causationid } : {}),
    ...(options.causationsource !== undefined ? { causationsource: options.causationsource } : {}),
    data: options.data,
  };
}

export function buildBinaryCloudEventHeaders(options: {
  id: string;
  type: string;
  source: string;
  time?: string;
  extra?: Record<string, string>;
}): MsgHdrs {
  const metadata = headers();
  for (const [name, value] of Object.entries({
    'ce-specversion': '1.0',
    'ce-source': options.source,
    'ce-id': options.id,
    'ce-type': options.type,
    'ce-time': options.time ?? DEFAULT_TIMESTAMP,
    ...options.extra,
  })) {
    metadata.set(name, value);
  }
  return metadata;
}
