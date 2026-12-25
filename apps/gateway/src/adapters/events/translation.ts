import { reconcileEventMetadata } from '@wallpaperdb/events/envelope';
import {
  AssetCapabilitiesSchema,
  BaseEventSchema,
  ProfileUpdatedEventSchema,
  PublicProfileSnapshotSchema,
  WallpaperColorsExtractedEventSchema,
  WallpaperPublishedSchema,
  WallpaperUploadedEventSchema,
  WallpaperVariantAvailableEventSchema,
  type AssetCapabilities,
  type ProfileUpdatedEvent,
  type PublicProfileSnapshot,
  type WallpaperColorsExtractedEvent,
  type WallpaperPublished,
  type WallpaperUploadedEvent,
  type WallpaperVariantAvailableEvent,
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
const historicalProfile = PublicProfileSnapshotSchema.strip();
type LegacyEvent =
  | WallpaperUploadedEvent
  | WallpaperVariantAvailableEvent
  | WallpaperColorsExtractedEvent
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

// These payload schemas are shared producer contracts owned by @wallpaperdb/events.
function parseLegacy(value: unknown): LegacyEvent | undefined {
  const base = BaseEventSchema.safeParse(value);
  if (!base.success) return undefined;
  switch (base.data.eventType) {
    case 'wallpaper.uploaded':
      return WallpaperUploadedEventSchema.safeParse(value).data;
    case 'wallpaper.variant.available':
      return WallpaperVariantAvailableEventSchema.safeParse(value).data;
    case 'wallpaper.colors.extracted':
      return WallpaperColorsExtractedEventSchema.safeParse(value).data;
    case 'wallpaper.published':
      return publishedWallpaper.safeParse(value).data;
    case 'asset.capabilities':
      return parseCapabilities(value);
    case 'profile.updated':
      return ProfileUpdatedEventSchema.safeParse(value).data;
    case 'profile.created': {
      const created = decodeCreated(value);
      if (Option.isNone(created)) return undefined;
      const profile = historicalProfile.safeParse(created.value.profile);
      return profile.success
        ? { ...base.data, eventType: 'profile.created', profile: profile.data }
        : undefined;
    }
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

/** The producer of an event from before CloudEvents. Asset has always sent envelopes. */
function legacySource(eventType: LegacyEvent['eventType']): string | undefined {
  switch (eventType) {
    case 'asset.capabilities':
      return undefined;
    case 'wallpaper.uploaded':
      return 'wallpaperdb/ingestor';
    case 'wallpaper.variant.available':
      return 'wallpaperdb/media';
    case 'wallpaper.colors.extracted':
      return 'wallpaperdb/color-extractor';
    case 'wallpaper.published':
      return 'wallpaperdb/wallpaper';
    case 'profile.created':
    case 'profile.updated':
      return 'wallpaperdb/profile';
  }
}

function toChange(event: LegacyEvent, occurrence: Occurrence): ProjectionChange {
  switch (event.eventType) {
    case 'wallpaper.uploaded':
      return {
        _tag: 'WallpaperUploaded',
        occurrence,
        wallpaperId: event.wallpaper.id,
        profileId: event.wallpaper.userId,
        uploadedAt: DateTime.formatIso(DateTime.makeUnsafe(event.wallpaper.uploadedAt)),
      };
    case 'wallpaper.variant.available': {
      const { wallpaperId, ...variant } = event.variant;
      return {
        _tag: 'VariantAvailable',
        occurrence,
        wallpaperId,
        variant: {
          ...variant,
          createdAt: DateTime.formatIso(DateTime.makeUnsafe(variant.createdAt)),
        },
      };
    }
    case 'wallpaper.published':
      return {
        _tag: 'WallpaperPublished',
        occurrence,
        wallpaperId: event.wallpaperId,
        profileId: event.contributorId,
        assetId: event.assetId,
        sourceId: event.initialAnalysisSourceId,
      };
    case 'asset.capabilities':
      return { _tag: 'AssetCapabilitiesAnnounced', occurrence, snapshot: event.snapshot };
    case 'wallpaper.colors.extracted':
      if (event.schemaVersion === 2)
        return {
          _tag: 'AssetColorsMeasured',
          occurrence,
          assetId: event.assetId,
          sourceId: event.sourceId,
          descriptor: event.measurements,
          provenance: event.provenance,
        };
      return {
        _tag: 'ColorsMeasured',
        occurrence,
        wallpaperId: event.wallpaperId,
        descriptor: event.measurements,
        original: event.original,
        provenance: event.provenance,
      };
    case 'profile.created':
    case 'profile.updated':
      return { _tag: 'ProfilePublished', occurrence, profile: { ...event.profile } };
  }
}
