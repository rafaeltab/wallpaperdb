import { reconcileEventMetadata } from '@wallpaperdb/events/envelope';
import {
  AssetCapabilitiesSchema,
  BaseEventSchema,
  ProfileDeletedEventSchema,
  ProfileUpdatedEventSchema,
  PublicProfileSnapshotSchema,
  WALLPAPER_DELETED_SUBJECT,
  WallpaperColorsExtractedEventSchema,
  WallpaperDeletedSchema,
  WallpaperPublishedSchema,
  type AssetCapabilities,
  type ProfileDeletedEvent,
  type ProfileUpdatedEvent,
  type PublicProfileSnapshot,
  type WallpaperColorsExtractedEvent,
  type WallpaperPublished,
} from '@wallpaperdb/events';
import { DateTime, Option, Predicate, Schema, SchemaGetter } from 'effect';
import type { MsgHdrs } from 'nats';
import { z } from 'zod';
import type { Occurrence, ProjectionChange } from '../../capabilities/projection/index.js';

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeUtf8 = Option.liftThrowable((payload: Uint8Array) =>
  new TextDecoder('utf-8', { fatal: true }).decode(payload)
);
const decodeCreated = Schema.decodeUnknownOption(
  Schema.Struct({
    eventType: Schema.Literal('profile.created'),
    profile: Schema.Unknown,
  })
);
const calendarDate = [
  /\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8]))/
    .source,
  /(?:\d{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29/.source,
].join('|');
const clockTime = /(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?/.source;
const offset = /(?:[zZ]|[+-](?:[01]\d|2[0-3]):[0-5]\d)/.source;
// DateTime normalizes the UTC second; retain the validated decimal fraction separately.
function occurrenceTime(value: string): string {
  const utc = DateTime.formatIso(DateTime.makeUnsafe(value.toUpperCase()));
  const fraction = (/\.(\d+)/.exec(value)?.[1] ?? '').replace(/0+$/, '').padEnd(3, '0');
  return `${utc.slice(0, -4)}${fraction}Z`;
}
const cloudTime = Schema.String.check(
  Schema.isPattern(new RegExp(`^(?:${calendarDate})[tT]${clockTime}${offset}$`))
).pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform(occurrenceTime),
    encode: SchemaGetter.passthrough(),
  })
);
const cloudMetadata = Schema.Struct({
  specversion: Schema.Literal('1.0'),
  id: Schema.NonEmptyString,
  source: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  time: cloudTime,
  correlationid: Schema.optionalKey(Schema.String),
  causationid: Schema.optionalKey(Schema.String),
  causationsource: Schema.optionalKey(Schema.String),
});
const decodeCloudMetadata = Schema.decodeUnknownOption(cloudMetadata);
const decodeCloud = Schema.decodeUnknownOption(
  Schema.Struct({ ...cloudMetadata.fields, data: Schema.Record(Schema.String, Schema.Unknown) })
);
const publishedWallpaper = WallpaperPublishedSchema.extend({
  ...BaseEventSchema.shape,
  eventType: z.literal('wallpaper.published'),
});
const capabilitiesEvent = BaseEventSchema.extend({
  eventType: z.literal('asset.capabilities'),
}).passthrough();
const wallpaperDeletedEvent = WallpaperDeletedSchema.extend({
  ...BaseEventSchema.shape,
  eventType: z.literal(WALLPAPER_DELETED_SUBJECT),
});
const historicalProfile = PublicProfileSnapshotSchema.strip();
type LegacyEvent =
  | WallpaperColorsExtractedEvent
  | z.infer<typeof wallpaperDeletedEvent>
  | ProfileUpdatedEvent
  | (WallpaperPublished & {
      eventId: string;
      eventType: 'wallpaper.published';
      timestamp: string;
    })
  | {
      eventId: string;
      eventType: 'asset.capabilities';
      timestamp: string;
      snapshot: AssetCapabilities;
    }
  | ProfileDeletedEvent
  | {
      eventId: string;
      eventType: 'profile.created';
      timestamp: string;
      profile: PublicProfileSnapshot;
    };

function parseCapabilities(value: unknown): LegacyEvent | undefined {
  const event = capabilitiesEvent.safeParse(value);
  if (!event.success) return undefined;
  const { eventId, eventType, timestamp, ...data } = event.data;
  const snapshot = AssetCapabilitiesSchema.safeParse(data);
  return snapshot.success ? { eventId, eventType, timestamp, snapshot: snapshot.data } : undefined;
}

function normalizeHistoricalProfileUpdated(value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    'change' in value &&
    typeof value.change === 'object' &&
    value.change !== null &&
    'type' in value.change &&
    value.change.type === 'picture-changed' &&
    'asset' in value.change &&
    value.change.asset !== null &&
    typeof value.change.asset === 'object'
  )
    return { ...value, change: { ...value.change, asset: null } };
  return value;
}

function parseCreated(
  value: unknown,
  base: z.infer<typeof BaseEventSchema>
): LegacyEvent | undefined {
  const created = decodeCreated(value);
  if (Option.isNone(created)) return undefined;
  const profile = historicalProfile.safeParse(created.value.profile);
  return profile.success
    ? { ...base, eventType: 'profile.created', profile: profile.data }
    : undefined;
}

// These payload schemas are shared producer contracts owned by @wallpaperdb/events.
function parseLegacy(value: unknown): LegacyEvent | undefined {
  const base = BaseEventSchema.safeParse(value);
  if (!base.success) return undefined;
  switch (base.data.eventType) {
    case 'wallpaper.colors.extracted':
      return WallpaperColorsExtractedEventSchema.safeParse(value).data;
    case 'wallpaper.published':
      return publishedWallpaper.safeParse(value).data;
    case 'asset.capabilities':
      return parseCapabilities(value);
    case 'wallpaper.deleted':
      return wallpaperDeletedEvent.safeParse(value).data;
    case 'profile.updated':
      return ProfileUpdatedEventSchema.safeParse(normalizeHistoricalProfileUpdated(value)).data;
    case 'profile.deleted':
      return ProfileDeletedEventSchema.safeParse(value).data;
    case 'profile.created':
      return parseCreated(value, base.data);
    default:
      return undefined;
  }
}

export type TranslatedEvent =
  | {
      readonly _tag: 'Translated';
      readonly change: ProjectionChange;
      readonly correlationId?: string;
      readonly causationId?: string;
      readonly causationSource?: string;
    }
  | { readonly _tag: 'Invalid' };

export function translate(
  subject: string,
  payload: Uint8Array,
  headers?: MsgHdrs
): TranslatedEvent {
  const raw = Option.flatMap(decodeUtf8(payload), decodeJson);
  if (Option.isNone(raw)) return { _tag: 'Invalid' };
  const envelope = decodeCloud(raw.value);
  if (Predicate.hasProperty(raw.value, 'specversion') && Option.isNone(envelope))
    return { _tag: 'Invalid' };
  const event = parseLegacy(
    Option.isSome(envelope)
      ? {
          ...envelope.value.data,
          eventId: envelope.value.id,
          eventType: envelope.value.type,
          timestamp: envelope.value.time,
        }
      : raw.value
  );
  if (!event || event.eventType !== subject) return { _tag: 'Invalid' };
  const result = reconcileEventMetadata(
    raw.value,
    headers,
    { ...event, timestamp: occurrenceTime(event.timestamp) },
    (value) => Option.getOrUndefined(decodeCloudMetadata(value))
  );
  if (!result.valid) return { _tag: 'Invalid' };
  const metadata = result.value;
  const source = metadata ? metadata.source : legacySource(event.eventType);
  if (source === undefined) return { _tag: 'Invalid' };
  const occurrence: Occurrence = {
    source,
    id: event.eventId,
    occurredAt: occurrenceTime(event.timestamp),
  };
  return {
    _tag: 'Translated',
    change: toChange(event, occurrence),
    ...projectionMetadata(metadata),
  };
}

function projectionMetadata(metadata: typeof cloudMetadata.Type | undefined) {
  if (!metadata) return {};
  return {
    ...(metadata.correlationid ? { correlationId: metadata.correlationid } : {}),
    ...(metadata.causationid ? { causationId: metadata.causationid } : {}),
    ...(metadata.causationsource ? { causationSource: metadata.causationsource } : {}),
  };
}

/** Events that were never sent without CloudEvents metadata have no legacy source. */
function legacySource(eventType: LegacyEvent['eventType']): string | undefined {
  switch (eventType) {
    case 'wallpaper.colors.extracted':
      return 'wallpaperdb/color-extractor';
    case 'wallpaper.published':
      return 'wallpaperdb/wallpaper';
    case 'wallpaper.deleted':
    case 'asset.capabilities':
      return undefined;
    case 'profile.created':
    case 'profile.updated':
    case 'profile.deleted':
      return 'wallpaperdb/profile';
  }
}

function toChange(event: LegacyEvent, occurrence: Occurrence): ProjectionChange {
  switch (event.eventType) {
    case 'wallpaper.published':
      return {
        _tag: 'WallpaperPublished',
        occurrence,
        wallpaperId: event.wallpaperId,
        version: event.version,
        profileId: event.contributorId,
        assetId: event.assetId,
        sourceId: event.initialAnalysisSourceId,
      };
    case 'asset.capabilities':
      return { _tag: 'AssetCapabilitiesAnnounced', occurrence, snapshot: event.snapshot };
    case 'wallpaper.colors.extracted':
      return {
        _tag: 'AssetColorsMeasured',
        occurrence,
        assetId: event.assetId,
        sourceId: event.sourceId,
        revision: event.revision,
        descriptor: event.measurements,
        provenance: event.provenance,
      };
    case 'wallpaper.deleted':
      return {
        _tag: 'WallpaperDeleted',
        occurrence,
        wallpaperId: event.wallpaperId,
        assetId: event.assetId,
      };
    case 'profile.created':
    case 'profile.updated':
      return { _tag: 'ProfilePublished', occurrence, profile: { ...event.profile } };
    case 'profile.deleted':
      return {
        _tag: 'ProfileDeleted',
        occurrence,
        profileId: event.profile.id,
        version: event.profile.version,
      };
  }
}
