import { randomUUID } from 'node:crypto';
import type { Client } from '@opensearch-project/opensearch';
import { Effect, Option, Schema } from 'effect';
import { StartupDiagnostic } from '../../startup-diagnostics.js';
import { startupErrorCode, startupStatusCode } from './failures.js';
import { compatibleWallpaperMapping } from './mapping-compatibility.js';
import {
  SearchProtocolError,
  type SearchRequest,
  SearchRequestError,
} from './conditional-write.js';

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
/** Stored when an index is created, and as lasting as the index. */
const buildMetadata = Schema.Struct({
  id: Schema.NonEmptyString,
  projectionVersion: Schema.Int,
  requiredBackfills: Schema.Array(Schema.String),
});
export type IndexBuild = typeof buildMetadata.Type & {
  /** False for an index from before this metadata existed. */
  readonly recorded: boolean;
};

export interface IndexPlan {
  readonly name: string;
  readonly mapping: IndexMapping;
  readonly projectionVersion: number;
  /** A new index is incomplete until these backfills complete. */
  readonly backfills: readonly string[];
}

/** An index from before this metadata existed was filled from the complete event history. */
function decodeBuild(name: string, body: unknown): Option.Option<IndexBuild> {
  return Schema.decodeUnknownOption(
    Schema.Struct({
      [name]: Schema.Struct({
        mappings: Schema.Struct({
          _meta: Schema.optionalKey(
            Schema.Struct({ wallpaperdb: Schema.optionalKey(buildMetadata) })
          ),
        }),
      }),
    })
  )(body).pipe(
    Option.map((indices): IndexBuild => {
      const build = indices[name].mappings._meta?.wallpaperdb;
      return build === undefined
        ? { id: name, projectionVersion: 1, requiredBackfills: [], recorded: false }
        : { ...build, recorded: true };
    })
  );
}

const inspectIndex = Effect.fnUntraced(function* (
  request: SearchRequest,
  client: Client,
  { name, mapping, projectionVersion }: IndexPlan
) {
  const actual = yield* request(() => client.indices.getMapping({ index: name })).pipe(
    Effect.mapError((cause) => startupFailure('inspect-index', cause, name))
  );
  if (mapping.source !== undefined && !compatibleWallpaperMapping(name, actual.body))
    return yield* unusableIndex(
      name,
      'IncompatibleWallpaperMapping',
      'Use a fresh OPENSEARCH_INDEX with the current wallpaper mapping. Preserve the old index and review the service upgrade guide before rebuilding catalogue data.'
    );
  const build = decodeBuild(name, actual.body);
  if (build._tag === 'None' || build.value.projectionVersion !== projectionVersion)
    return yield* unusableIndex(
      name,
      'IndexOfAnotherProjectionVersion',
      'Give every PROJECTION_VERSION its own indices. Without OPENSEARCH_*INDEX variables in the environment, Gateway names them by version.'
    );
  return build.value;
});

function unusableIndex(index: string, code: string, remediation: string) {
  return new OpenSearchStartupError({
    diagnostic: { dependency: 'opensearch', operation: 'inspect-index', code, index, remediation },
    cause: new SearchProtocolError({ message: 'This deployment cannot use the existing index' }),
  });
}

export const ensureIndex = Effect.fn('catalogue.storage.ensure-index')(function* (
  request: SearchRequest,
  client: Client,
  plan: IndexPlan
) {
  const { name, mapping } = plan;
  const exists = yield* request(() => client.indices.exists({ index: name })).pipe(
    Effect.mapError((cause) => startupFailure('inspect-index', cause, name))
  );
  if (exists.body) {
    const build = yield* inspectIndex(request, client, plan);
    const properties = mapping.addable ?? mapping.properties;
    yield* request(() => client.indices.putMapping({ index: name, body: { properties } })).pipe(
      Effect.mapError((cause) => startupFailure('update-index-mapping', cause, name))
    );
    return build;
  }
  const build: typeof buildMetadata.Type = {
    id: randomUUID(),
    projectionVersion: plan.projectionVersion,
    requiredBackfills: plan.backfills,
  };
  yield* request(() =>
    client.indices.create({
      index: name,
      body: {
        settings: mapping.settings,
        mappings: {
          _meta: { wallpaperdb: build },
          properties: mapping.properties,
          ...(mapping.source === undefined ? {} : { _source: mapping.source }),
        },
      },
    })
  ).pipe(
    Effect.mapError((cause) => startupFailure('create-index', cause, name)),
    Effect.catch((error) =>
      request(() => client.indices.exists({ index: name })).pipe(
        Effect.mapError((cause) => startupFailure('recheck-index', cause, name)),
        Effect.flatMap((result) => (result.body ? Effect.void : Effect.fail(error)))
      )
    )
  );
  return yield* inspectIndex(request, client, plan);
});
