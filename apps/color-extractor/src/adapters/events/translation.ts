import { reconcileEventMetadata } from '@wallpaperdb/events/envelope';
import { AssetAnalysisInputAcceptedCloudEventSchema } from '@wallpaperdb/events/schemas';
import { Option } from 'effect';
import type { MsgHdrs } from 'nats';
import type { AnalysisRequest } from '../../capabilities/analysis/index.js';

const decode = Option.liftThrowable((payload: Uint8Array): unknown =>
  JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
);
const envelopeSchema = AssetAnalysisInputAcceptedCloudEventSchema.omit({
  data: true,
  datacontenttype: true,
}).strip();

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
