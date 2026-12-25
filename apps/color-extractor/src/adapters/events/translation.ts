import { reconcileEventMetadata } from '@wallpaperdb/events/envelope';
import {
  AssetAnalysisInputAcceptedCloudEventSchema,
  AssetCapabilitiesCloudEventSchema,
  WALLPAPER_DELETED_SUBJECT,
  WallpaperDeletedSchema,
} from '@wallpaperdb/events/schemas';
import { Option } from 'effect';
import type { MsgHdrs } from 'nats';
import { z } from 'zod';
import type { AnalysisRequest } from '../../capabilities/analysis/index.js';

const decode = Option.liftThrowable((payload: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
);
const envelopeSchema = AssetAnalysisInputAcceptedCloudEventSchema.omit({
  data: true,
  datacontenttype: true,
}).strip();
const wallpaperDeletedSchema = z.object({
  specversion: z.literal('1.0'),
  source: z.string().url(),
  id: z.string().min(1),
  type: z.literal(WALLPAPER_DELETED_SUBJECT),
  time: z.string().datetime(),
  datacontenttype: z.literal('application/json'),
  correlationid: z.string().min(1).optional(),
  causationid: z.string().min(1).optional(),
  causationsource: z.string().min(1).optional(),
  data: WallpaperDeletedSchema,
});

export function translateAnalysisInput(
  payload: Uint8Array,
  headers?: MsgHdrs
): AnalysisRequest | undefined {
  const raw = decode(payload);
  if (Option.isNone(raw)) return undefined;
  const parsed = AssetAnalysisInputAcceptedCloudEventSchema.safeParse(raw.value);
  if (!parsed.success) return undefined;
  const { id, source, type, time, correlationid, causationid, data } = parsed.data;
  const metadata = reconcileEventMetadata(
    raw.value,
    headers,
    { eventId: id, eventType: type, timestamp: time },
    (value) => envelopeSchema.safeParse(value).data
  );
  if (!metadata.valid) return undefined;
  return {
    analysisInputId: data.analysisInputId,
    assetId: data.assetId,
    sourceId: data.sourceId,
    occurrence: { source, id },
    timestamp: time,
    ...(correlationid ? { correlationId: correlationid } : {}),
    ...(causationid ? { causationId: causationid } : {}),
  };
}

/** What an owner says about an Asset's existence. */
export interface AssetNotice {
  readonly assetId: string;
  readonly ended: boolean;
  readonly occurrence: { readonly source: string; readonly id: string };
  readonly correlationId?: string;
  readonly causationId?: string;
}

/** Wallpaper sends this only for published Wallpapers. */
export function translateWallpaperDeletion(payload: Uint8Array): AssetNotice | undefined {
  const raw = decode(payload);
  if (Option.isNone(raw)) return undefined;
  return notice(wallpaperDeletedSchema.safeParse(raw.value).data, () => true);
}

/** Asset announces the end of every Asset, and also everything it can deliver until then. */
export function translateCapabilities(payload: Uint8Array): AssetNotice | undefined {
  const raw = decode(payload);
  if (Option.isNone(raw)) return undefined;
  return notice(AssetCapabilitiesCloudEventSchema.safeParse(raw.value).data, (d) => d.terminal);
}

function notice<Data extends { readonly assetId: string }>(
  event:
    | {
        readonly source: string;
        readonly id: string;
        readonly correlationid?: string;
        readonly causationid?: string;
        readonly data: Data;
      }
    | undefined,
  ended: (data: Data) => boolean
): AssetNotice | undefined {
  if (!event) return undefined;
  const { source, id, correlationid, causationid, data } = event;
  return {
    assetId: data.assetId,
    ended: ended(data),
    occurrence: { source, id },
    ...(correlationid ? { correlationId: correlationid } : {}),
    ...(causationid ? { causationId: causationid } : {}),
  };
}
