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

export function searchDiagnostic(cause: unknown): Record<string, string | number> {
  if (typeof cause === 'object' && cause !== null) {
    if ('cause' in cause && cause.cause !== undefined && cause.cause !== cause)
      return searchDiagnostic(cause.cause);
    const out: Record<string, string | number> = {};
    if ('name' in cause && typeof cause.name === 'string') out.name = cause.name;
    else if ('_tag' in cause && typeof cause._tag === 'string') out.name = cause._tag;
    if ('statusCode' in cause && typeof cause.statusCode === 'number')
      out.statusCode = cause.statusCode;
    if ('errorType' in cause && typeof cause.errorType === 'string')
      out.errorType = cause.errorType;
    if (Object.keys(out).length > 0) return out;
  }
  return { name: 'UnknownError' };
}
