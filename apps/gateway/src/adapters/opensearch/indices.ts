import { Effect, Schema } from 'effect';
import { colorUtilityFields } from '../../capabilities/catalogue/index.js';
import { StartupDiagnostic } from '../../startup-diagnostics.js';
import {
  SearchProtocolError,
  SearchRequestError,
  type SearchStorage,
} from './conditional-write.js';

export class OpenSearchStartupError extends Schema.TaggedError<OpenSearchStartupError>()(
  'OpenSearchStartupError',
  { diagnostic: StartupDiagnostic, cause: Schema.Defect() }
) {}
const startupErrorCode = Schema.decodeUnknownOption(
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
const startupStatusCode = Schema.decodeUnknownOption(
  Schema.Struct({
    meta: Schema.Struct({
      statusCode: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
    }),
  })
);

export function startupFailure(
  operation:
    | 'initialize-client'
    | 'inspect-index'
    | 'create-index'
    | 'recheck-index'
    | 'update-index-mapping',
  cause: unknown,
  index?: string
): OpenSearchStartupError {
  const underlying = cause instanceof SearchRequestError ? cause.cause : cause;
  const code = startupErrorCode(underlying);
  const statusCode = startupStatusCode(underlying);
  return new OpenSearchStartupError({
    diagnostic: {
      dependency: 'opensearch',
      operation,
      code: code._tag === 'Some' ? code.value.name : 'UnknownError',
      ...(index === undefined ? {} : { index }),
      ...(statusCode._tag === 'Some' ? { statusCode: statusCode.value.meta.statusCode } : {}),
    },
    cause,
  });
}

type IndexMapping = {
  settings?: Record<string, unknown>;
  source?: { excludes: string[] };
  properties: Record<string, unknown>;
  /** The properties that startup may add to an existing index. */
  addable?: Record<string, unknown>;
};
const indexedMappingField = (type: 'keyword' | 'float' | 'integer' | 'long') =>
  Schema.Struct({
    type: Schema.Literal(type),
    index: Schema.optionalKey(Schema.Boolean),
    doc_values: Schema.optionalKey(Schema.Boolean),
  }).check(Schema.makeFilter((field) => field.index !== false && field.doc_values !== false));
// Projection writes ISO timestamps, including those supplied by upstream events.
const isoDateMappingField = Schema.Struct({
  type: Schema.Literal('date'),
  index: Schema.optionalKey(Schema.Boolean),
  doc_values: Schema.optionalKey(Schema.Boolean),
  format: Schema.optionalKey(Schema.String),
}).check(
  Schema.makeFilter(
    (field) =>
      field.index !== false &&
      field.doc_values !== false &&
      (field.format === undefined ||
        field.format
          .split('||')
          .some(
            (format) =>
              format === 'strict_date_optional_time' ||
              format === 'strict_date_optional_time_nanos' ||
              format === 'date_optional_time'
          ))
  )
);
const disabledMappingObject = Schema.Struct({
  type: Schema.Literal('object'),
  enabled: Schema.Literal(false),
});
const verifyWallpaperMapping = Effect.fnUntraced(function* (
  storage: SearchStorage,
  name: string,
  mapping: IndexMapping
) {
  if (mapping.source === undefined) return;

  const actual = yield* storage
    .request(() => storage.client.indices.getMapping({ index: name }))
    .pipe(Effect.mapError((cause) => startupFailure('inspect-index', cause, name)));
  const observed = Schema.decodeUnknownOption(
    Schema.Struct({
      [name]: Schema.Struct({
        mappings: Schema.Struct({
          _source: Schema.Struct({
            excludes: Schema.Array(Schema.String),
            includes: Schema.optionalKey(Schema.Array(Schema.String)),
            enabled: Schema.optionalKey(Schema.Boolean),
          }),
          properties: Schema.Struct({
            wallpaperId: indexedMappingField('keyword'),
            userId: indexedMappingField('keyword'),
            variants: Schema.Struct({
              type: Schema.Literal('nested'),
              properties: Schema.Struct({
                width: indexedMappingField('integer'),
                height: indexedMappingField('integer'),
                aspectRatio: indexedMappingField('float'),
                format: indexedMappingField('keyword'),
                fileSizeBytes: indexedMappingField('long'),
                createdAt: isoDateMappingField,
              }),
            }),
            colorReady: indexedMappingField('keyword'),
            colorSnapshot: disabledMappingObject,
            colorOrder: Schema.Struct({
              type: Schema.Literal('keyword'),
              index: Schema.Literal(false),
            }),
            variantOrder: disabledMappingObject,
            uploadedAt: isoDateMappingField,
            updatedAt: isoDateMappingField,
            utilities: Schema.Struct({
              type: Schema.optionalKey(Schema.Literal('object')),
              enabled: Schema.optionalKey(Schema.Literal(true)),
              dynamic: Schema.Literal('strict'),
              properties: Schema.Record(Schema.String, indexedMappingField('float')),
            }),
          }),
        }),
      }),
    })
  )(actual.body);
  if (
    observed._tag === 'None' ||
    observed.value[name].mappings._source.enabled === false ||
    (observed.value[name].mappings._source.includes?.length ?? 0) !== 0 ||
    observed.value[name].mappings._source.excludes.length !== 1 ||
    observed.value[name].mappings._source.excludes[0] !== 'utilities' ||
    Object.keys(observed.value[name].mappings.properties.utilities.properties).length !==
      colorUtilityFields.length ||
    !colorUtilityFields.every(
      (key) => observed.value[name].mappings.properties.utilities.properties[key] !== undefined
    )
  )
    return yield* new OpenSearchStartupError({
      diagnostic: {
        dependency: 'opensearch',
        operation: 'inspect-index',
        code: 'IncompatibleWallpaperMapping',
        index: name,
        remediation:
          'Use a fresh OPENSEARCH_INDEX with the current wallpaper mapping. Preserve the old index and review the service upgrade guide before rebuilding catalogue data.',
      },
      cause: new SearchProtocolError({
        message: 'Catalogue wallpaper mapping differs from the required fresh index',
      }),
    });
});
export const ensureIndex = Effect.fn('catalogue.storage.ensure-index')(function* (
  storage: SearchStorage,
  name: string,
  mapping: IndexMapping
) {
  const exists = yield* storage
    .request(() => storage.client.indices.exists({ index: name }))
    .pipe(Effect.mapError((cause) => startupFailure('inspect-index', cause, name)));
  if (exists.body) {
    yield* verifyWallpaperMapping(storage, name, mapping);
    const properties = mapping.addable ?? mapping.properties;
    yield* storage
      .request(() => storage.client.indices.putMapping({ index: name, body: { properties } }))
      .pipe(Effect.mapError((cause) => startupFailure('update-index-mapping', cause, name)));
    return;
  }
  yield* storage
    .request(() =>
      storage.client.indices.create({
        index: name,
        body: {
          settings: mapping.settings,
          mappings: {
            properties: mapping.properties,
            ...(mapping.source === undefined ? {} : { _source: mapping.source }),
          },
        },
      })
    )
    .pipe(
      Effect.mapError((cause) => startupFailure('create-index', cause, name)),
      Effect.catch((error) =>
        storage
          .request(() => storage.client.indices.exists({ index: name }))
          .pipe(
            Effect.mapError((cause) => startupFailure('recheck-index', cause, name)),
            Effect.flatMap((result) => (result.body ? Effect.void : Effect.fail(error)))
          )
      )
    );
  yield* verifyWallpaperMapping(storage, name, mapping);
});
