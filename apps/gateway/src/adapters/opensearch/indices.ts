import { Effect, Schema } from 'effect';
import { StartupDiagnostic } from '../../startup-diagnostics.js';
import {
  SearchProtocolError,
  SearchRequestError,
  type SearchStorage,
} from './conditional-write.js';
import { startupErrorCode, startupStatusCode } from './failures.js';
import { compatibleWallpaperMapping } from './mapping-compatibility.js';

export class OpenSearchStartupError extends Schema.TaggedError<OpenSearchStartupError>()(
  'OpenSearchStartupError',
  { diagnostic: StartupDiagnostic, cause: Schema.Defect() }
) {}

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
const verifyWallpaperMapping = Effect.fnUntraced(function* (
  storage: SearchStorage,
  name: string,
  mapping: IndexMapping
) {
  if (mapping.source === undefined) return;

  const actual = yield* storage
    .request(() => storage.client.indices.getMapping({ index: name }))
    .pipe(Effect.mapError((cause) => startupFailure('inspect-index', cause, name)));
  if (!compatibleWallpaperMapping(name, actual.body))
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
