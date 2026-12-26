import type { Client } from '@opensearch-project/opensearch';
import { Data, Effect, Schema } from 'effect';
import { storageError } from './documents.js';

export class SearchRequestError extends Schema.TaggedError<SearchRequestError>()(
  'SearchRequestError',
  { cause: Schema.Defect() }
) {}
export class SearchProtocolError extends Data.TaggedError('SearchProtocolError')<{
  readonly message: string;
}> {}

/** Sends one request that ends with the scope of the client. */
export type SearchRequest = <T>(
  send: () => Promise<T> & { abort(): void }
) => Effect.Effect<T, SearchRequestError>;
export interface SearchStorage {
  readonly client: Client;
  readonly request: SearchRequest;
}

const protocolError = (message: string) =>
  new SearchRequestError({ cause: new SearchProtocolError({ message }) });

const refreshResponse = Schema.decodeUnknownEffect(
  Schema.Struct({ _shards: Schema.Struct({ failed: Schema.Literal(0) }) })
);

/** Makes every earlier write to the index searchable. */
export const refreshIndex = Effect.fn('catalogue.storage.refresh')(function* (
  storage: SearchStorage,
  index: string
) {
  const response = yield* storage.request(() => storage.client.indices.refresh({ index }));
  yield* refreshResponse(response.body);
});

const indexResponse = Schema.decodeUnknownEffect(
  Schema.Struct({
    _index: Schema.NonEmptyString,
    _id: Schema.NonEmptyString,
    result: Schema.Literals(['created', 'updated']),
    _shards: Schema.Struct({ failed: Schema.Literal(0) }),
  })
);

export const getDocument = Effect.fnUntraced(function* (
  storage: SearchStorage,
  index: string,
  id: string
) {
  return yield* storage
    .request(() => storage.client.get({ index, id }))
    .pipe(
      Effect.map((result): unknown => result.body),
      Effect.catch((error) => {
        const parsed = storageError(error.cause);
        return parsed._tag === 'Some' &&
          parsed.value.meta.statusCode === 404 &&
          parsed.value.meta.body?.error === undefined
          ? Effect.succeed(null)
          : Effect.fail(error);
      })
    );
});

interface StoredDocument<Document> {
  readonly _index: string;
  readonly _id: string;
  readonly _seq_no: number;
  readonly _primary_term: number;
  readonly _source: Document;
}

interface ConditionalWrite<Document> {
  readonly index: string;
  readonly id: string;
  readonly decode: (
    response: unknown
  ) => Effect.Effect<StoredDocument<Document>, Schema.SchemaError>;
  readonly identifies: (document: Document) => boolean;
  /** Returns null when the change is already reflected. */
  readonly next: (current: Document | null) => Document | null;
  readonly complete?: (document: Document) => object;
  /**
   * Sends the write, choosing when and whether it includes a refresh. Without it the write is only
   * visible to reads by ID.
   */
  readonly commit?: <E>(
    document: Document,
    send: (refresh: boolean) => Effect.Effect<boolean, E>
  ) => Effect.Effect<boolean, E | SearchRequestError | Schema.SchemaError>;
}

const isConflict = (error: SearchRequestError) => {
  const status = storageError(error.cause);
  return (
    status._tag === 'Some' &&
    status.value.meta.statusCode === 409 &&
    status.value.meta.body?.error?.type === 'version_conflict_engine_exception'
  );
};

const load = Effect.fnUntraced(function* <Document extends object>(
  storage: SearchStorage,
  { index, id, decode, identifies }: ConditionalWrite<Document>
) {
  const existing = yield* getDocument(storage, index, id);
  if (existing === null) return null;
  const stored = yield* decode(existing);
  if (stored._id !== id || stored._index !== index || !identifies(stored._source))
    return yield* protocolError('Stored source identity differs');
  return stored;
});

/** Succeeds with false when another writer changed the document after it was loaded. */
const replace = Effect.fnUntraced(function* <Document extends object>(
  storage: SearchStorage,
  { index, id }: ConditionalWrite<Document>,
  stored: StoredDocument<Document> | null,
  body: object,
  refresh: boolean
) {
  if (Buffer.byteLength(JSON.stringify(body)) > 5 * 1024 * 1024)
    return yield* protocolError('Indexing payload exceeds byte limit');
  const response = yield* storage
    .request(() =>
      storage.client.index({
        index,
        id,
        body,
        refresh,
        ...(stored === null
          ? { op_type: 'create' as const }
          : { if_seq_no: stored._seq_no, if_primary_term: stored._primary_term }),
      })
    )
    .pipe(Effect.catchIf(isConflict, () => Effect.succeed(null)));
  if (response === null) return false;
  const acknowledged = yield* indexResponse(response.body);
  if (acknowledged._id !== id || acknowledged._index !== index)
    return yield* protocolError('Indexing acknowledgement differs');
  return true;
});

/** Applies one change to the current document, starting over when another writer got there first. */
export const writeConditionally = Effect.fn('catalogue.storage.write-conditionally')(function* <
  Document extends object,
>(
  storage: SearchStorage,
  write: ConditionalWrite<Document>
): Effect.fn.Return<
  { readonly written: boolean; readonly document: Document | null },
  SearchRequestError | Schema.SchemaError
> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const stored = yield* load(storage, write);
    const current = stored?._source ?? null;
    const document = write.next(current);
    if (document === null) return { written: false, document: current };
    const send = (refresh: boolean) =>
      Effect.suspend(() => {
        const body = write.complete === undefined ? document : write.complete(document);
        return replace(storage, write, stored, body, refresh);
      });
    if (yield* write.commit === undefined ? send(false) : write.commit(document, send))
      return { written: true, document };
  }
  return yield* protocolError('Concurrent projection retry limit reached');
});
