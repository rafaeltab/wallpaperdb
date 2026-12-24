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
class SearchFailure extends Error {
  constructor(
    override readonly name: string,
    readonly meta?: ResponseMeta
  ) {
    super([name, meta?.statusCode, meta?.body?.error?.type].filter(Boolean).join(' '));
  }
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
  return new SearchFailure(code._tag === 'Some' ? code.value.name : 'UnknownError', meta);
}
