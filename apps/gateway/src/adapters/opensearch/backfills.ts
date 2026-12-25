import type { Client } from '@opensearch-project/opensearch';
import { Effect, Option, Schedule, Schema } from 'effect';
import {
  type BackfillRecord,
  BackfillStore,
  BackfillStoreUnavailable,
} from '../../capabilities/backfill/index.js';
import { storageError, timestamp, updateResponse } from './documents.js';
import { searchDiagnostic } from './failures.js';
import { type IndexBuild, startupFailure } from './indices.js';
import type { SearchRequest, SearchRequestError } from './conditional-write.js';
import { measure } from './telemetry.js';

const runsIndex = 'gateway_backfills';
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const storedRun = Schema.Struct({
  state: Schema.Literals(['running', 'completed', 'failed']),
  startedAt: timestamp,
  pages: count,
  facts: count,
  finishedAt: Schema.optionalKey(timestamp),
  failure: Schema.optionalKey(
    Schema.Literals([
      'source-unavailable',
      'catalogue-unavailable',
      'rejected-fact',
      'internal-error',
    ])
  ),
  completedAt: Schema.optionalKey(timestamp),
});
const storedCatchUps = Schema.decodeUnknownEffect(
  Schema.Struct({ docs: Schema.Array(Schema.Struct({ found: Schema.Boolean })) })
);
const storedRuns = Schema.decodeUnknownEffect(
  Schema.Struct({
    docs: Schema.Array(
      Schema.Union([
        Schema.Struct({ found: Schema.Literal(false) }),
        Schema.Struct({ found: Schema.Literal(true), _source: storedRun }),
      ])
    ),
  })
);

function toRecord({ completedAt, ...run }: typeof storedRun.Type): BackfillRecord {
  return {
    run,
    ...(completedAt === undefined ? {} : { completedAt }),
  };
}

const claimScript = `
  if (ctx.op == 'create') { ctx._source = params.run; }
  else if (ctx._source.state != 'running'
    || ctx._source.reportedAt.compareTo(params.abandonedBefore) <= 0) {
    ctx._source.remove('finishedAt');
    ctx._source.remove('failure');
    ctx._source.putAll(params.run);
  } else { ctx.op = 'none'; }
`;
const reportScript = `
  if (ctx._source.id == params.id && ctx._source.state == 'running') {
    ctx._source.putAll(params.report);
  } else { ctx.op = 'none'; }
`;

export interface FilledIndex {
  readonly build: IndexBuild;
  readonly sources: readonly string[];
}

const isExistingIndex = Schema.is(
  Schema.Struct({
    meta: Schema.Struct({
      body: Schema.Struct({
        error: Schema.Struct({ type: Schema.Literal('resource_already_exists_exception') }),
      }),
    }),
  })
);
const failureOf = (error: SearchRequestError) => Option.getOrUndefined(storageError(error.cause));

/** Looks before it creates, because OpenSearch can refuse new indices while existing ones work. */
const ensureRunsIndex = Effect.fnUntraced(function* (request: SearchRequest, client: Client) {
  const exists = yield* request(() => client.indices.exists({ index: runsIndex })).pipe(
    Effect.mapError((cause) => startupFailure('inspect-index', cause, runsIndex))
  );
  if (exists.body) return;
  yield* request(() =>
    client.indices.create({
      index: runsIndex,
      body: { mappings: { dynamic: false, properties: {} } },
    })
  ).pipe(
    Effect.catchIf(
      (error) => isExistingIndex(error.cause),
      () => Effect.void
    ),
    Effect.mapError((cause) => startupFailure('create-index', cause, runsIndex))
  );
});

/** Records belong to one build of an index, so a recreated index needs its backfills again. */
export const searchBackfillStore = Effect.fnUntraced(function* (
  request: SearchRequest,
  client: Client,
  indices: readonly FilledIndex[]
) {
  const ids = new Map<string, string>();
  for (const { build, sources } of indices)
    for (const source of [...build.requiredBackfills, ...sources])
      ids.set(source, `${build.id}:${source}`);
  /** One document for each index that has to catch up. */
  const catchUps = indices.flatMap(({ build }) =>
    build.recorded ? [`${build.id}:caught-up`] : []
  );
  if (ids.size > 0 || catchUps.length > 0) yield* ensureRunsIndex(request, client);
  const access = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    measure(operation, effect).pipe(
      Effect.mapError((cause) => new BackfillStoreUnavailable({ cause })),
      Effect.tapError((error) =>
        Effect.logError('Backfill store operation failed', {
          operation,
          cause: searchDiagnostic(error.cause),
        })
      )
    );
  /** Returns whether the script changed the record. */
  const update = (
    source: string,
    script: string,
    params: Record<string, unknown>,
    created?: Record<string, unknown>
  ) =>
    request(() =>
      client.update({
        index: runsIndex,
        id: ids.get(source) ?? source,
        retry_on_conflict: 5,
        body: {
          script: { lang: 'painless', source: script, params },
          ...(created === undefined ? {} : { scripted_upsert: true, upsert: created }),
        },
      })
    ).pipe(
      Effect.flatMap((response) => updateResponse(response.body)),
      Effect.map(({ result }) => result !== 'noop')
    );

  // Another catch-up is harmless, so unreadable records don't stop Gateway from starting.
  const caughtUp =
    catchUps.length === 0 ||
    (yield* request(() => client.mget({ index: runsIndex, body: { ids: catchUps } })).pipe(
      Effect.flatMap((response) => storedCatchUps(response.body)),
      Effect.map(({ docs }) => docs.every(({ found }) => found)),
      Effect.retry({ schedule: Schedule.spaced('250 millis'), times: 8 }),
      Effect.catch((error) =>
        Effect.logWarning('Catch-up records could not be read', error).pipe(Effect.as(false))
      )
    ));

  return BackfillStore.of({
    caughtUp,
    required: indices.flatMap(({ build }) => build.requiredBackfills),
    records: Effect.fn('catalogue.storage.backfill-records')((sources: readonly string[]) =>
      access(
        'backfill_records',
        Effect.gen(function* () {
          const records = new Map<string, BackfillRecord>();
          if (sources.length === 0) return records;
          const response = yield* request(() =>
            client.mget({
              index: runsIndex,
              body: { ids: sources.map((source) => ids.get(source) ?? source) },
            })
          );
          const { docs } = yield* storedRuns(response.body);
          docs.forEach((document, position) => {
            if (document.found) records.set(sources[position], toRecord(document._source));
          });
          return records;
        })
      )
    ),
    claim: Effect.fn('catalogue.storage.claim-backfill')((source, { id, now, abandonedBefore }) => {
      const run = {
        id,
        source,
        state: 'running',
        startedAt: now,
        reportedAt: now,
        pages: 0,
        facts: 0,
      };
      return access('backfill_claim', update(source, claimScript, { run, abandonedBefore }, run));
    }),
    report: Effect.fn('catalogue.storage.report-backfill')(
      (source, { id, now, pages, facts }, result) => {
        const outcome =
          result === undefined
            ? {}
            : result.failure === undefined
              ? { state: 'completed', finishedAt: now, completedAt: now }
              : { state: 'failed', finishedAt: now, failure: result.failure };
        return access(
          'backfill_report',
          update(source, reportScript, {
            id,
            report: { reportedAt: now, pages, facts, ...outcome },
          }).pipe(
            // Without its record, the run is no longer the current one.
            Effect.catchIf(
              (error) =>
                error._tag === 'SearchRequestError' && failureOf(error)?.meta.statusCode === 404,
              () => Effect.succeed(false)
            )
          )
        );
      }
    ),
    markCaughtUp: Effect.fn('catalogue.storage.mark-caught-up')((now) =>
      access(
        'backfill_caught_up',
        Effect.forEach(
          catchUps,
          (id) => request(() => client.index({ index: runsIndex, id, body: { caughtUpAt: now } })),
          { discard: true }
        )
      )
    ),
  });
});
