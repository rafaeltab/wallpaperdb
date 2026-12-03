import type { MsgHdrs } from "nats";

export interface CloudEventMetadata {
  readonly specversion: "1.0";
  readonly source: string;
  readonly id: string;
  readonly type: string;
  readonly time: string;
  readonly correlationid?: string;
  readonly causationid?: string;
  readonly causationsource?: string;
}

type MetadataResult<M> =
  | { readonly valid: false }
  | { readonly valid: true; readonly value: M | undefined };

type DecodedEventFields = {
  readonly eventId: string;
  readonly eventType: string;
  readonly timestamp: string;
};

const fields = [
  "specversion",
  "source",
  "id",
  "type",
  "time",
  "correlationid",
  "causationid",
  "causationsource",
] as const;

function findBinaryHeaders(headers: MsgHdrs | undefined): MsgHdrs | undefined {
  return headers?.keys().some((key) => key.toLowerCase().startsWith("ce-")) ? headers : undefined;
}

function decodeBinaryMetadata<M extends CloudEventMetadata>(
  headers: MsgHdrs,
  decode: (value: unknown) => M | undefined
): M | undefined {
  const attributes: Record<string, string> = {};
  for (const field of fields) {
    const values = headers.values(`ce-${field}`);
    if (values.length > 1) return undefined;
    const value = headers.get(`ce-${field}`);
    if (value) attributes[field] = value;
  }
  return decode(attributes);
}

function metadataAgreesWithEvent(
  structured: CloudEventMetadata | undefined,
  binary: CloudEventMetadata | undefined,
  event: DecodedEventFields
): boolean {
  for (const envelope of [structured, binary]) {
    if (
      envelope &&
      (envelope.id !== event.eventId ||
        envelope.type !== event.eventType ||
        envelope.time !== event.timestamp)
    ) {
      return false;
    }
  }
  return !structured || !binary || fields.every((field) => structured[field] === binary[field]);
}

/**
 * Reconcile structured and binary transport identities against the decoded event.
 * The caller's decoder owns allowed values and time normalization. Missing envelopes
 * preserve retained legacy input; partial, ambiguous or conflicting envelopes fail.
 * Structured payload validation and translation remain owned by the application.
 */
export function reconcileEventMetadata<M extends CloudEventMetadata>(
  raw: unknown,
  headers: MsgHdrs | undefined,
  event: DecodedEventFields,
  decode: (value: unknown) => M | undefined
): MetadataResult<M> {
  const hasStructured = typeof raw === "object" && raw !== null && "specversion" in raw;
  const binaryHeaders = findBinaryHeaders(headers);
  const structured = hasStructured ? decode(raw) : undefined;
  const binary = binaryHeaders ? decodeBinaryMetadata(binaryHeaders, decode) : undefined;
  if ((hasStructured && !structured) || (binaryHeaders && !binary)) return { valid: false };
  if (!metadataAgreesWithEvent(structured, binary, event)) return { valid: false };
  return { valid: true, value: structured ?? binary };
}
