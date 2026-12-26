import { Schema, type Option } from 'effect';
import { storageError } from './documents.js';

export const startupErrorCode = Schema.decodeUnknownOption(
  Schema.Struct({
    name: Schema.Literals([
      'OpenSearchClientError',
      'TimeoutError',
      'ConnectionError',
      'NoLivingConnectionsError',
      'SerializationError',
      'DeserializationError',
      'ConfigurationError',
      'ResponseError',
      'RequestAbortedError',
      'NotCompatibleError',
    ]),
  })
);
export const startupStatusCode = Schema.decodeUnknownOption(
  Schema.Struct({
    meta: Schema.Struct({
      statusCode: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    }),
  })
);

type ResponseMeta = Option.Option.Value<ReturnType<typeof storageError>>['meta'];
/** Client errors keep the request body, and OpenSearch quotes rejected field values in its reasons. */
export interface SearchFailure {
  readonly name: string;
  readonly statusCode?: number;
  readonly errorType?: string;
  readonly meta?: ResponseMeta;
}
export function searchFailure(cause: unknown): SearchFailure {
  const code = startupErrorCode(cause);
  const status = startupStatusCode(cause);
  const response = storageError(cause);
  const meta =
    response._tag === 'Some'
      ? response.value.meta
      : status._tag === 'Some'
        ? { ...status.value.meta, body: { error: { type: 'unrecognized_error' } } }
        : undefined;
  const statusCode = meta?.statusCode;
  const errorType = meta?.body?.error?.type;
  return {
    name: code._tag === 'Some' ? code.value.name : 'UnknownError',
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(errorType === undefined ? {} : { errorType }),
    ...(meta === undefined ? {} : { meta }),
  };
}

const searchDiagnosticKeys: readonly [string, string][] = [
  ['_tag', 'name'],
  ['name', 'name'],
  ['statusCode', 'statusCode'],
  ['errorType', 'errorType'],
];

function asObject(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

function pickScalarFields(
  record: object,
  keys: readonly [string, string][]
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [source, target] of keys) {
    const field: unknown = Reflect.get(record, source);
    if (typeof field === 'string' || typeof field === 'number') out[target] = field;
  }
  return out;
}

function unwrapCause(value: unknown): object | undefined {
  let record = asObject(value);
  for (let depth = 0; record && depth < 6; depth++) {
    const inner = asObject(Reflect.get(record, 'cause'));
    if (!inner || inner === record) return record;
    record = inner;
  }
  return record;
}

export function searchDiagnostic(cause: unknown): Record<string, string | number> {
  const leaf = unwrapCause(cause);
  if (!leaf) return { name: 'UnknownError' };
  const fields = pickScalarFields(leaf, searchDiagnosticKeys);
  return Object.keys(fields).length > 0 ? fields : { name: 'UnknownError' };
}
