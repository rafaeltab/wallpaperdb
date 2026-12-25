import { Clock, DateTime, Effect, Layer, Ref, Schedule, Schema } from 'effect';
import { ProjectCatalogue } from '../projection/index.js';
import {
  type BackfillFailure,
  type BackfillPage,
  type BackfillProgress,
  type BackfillRecord,
  type BackfillSource,
  BackfillSources,
  type BackfillStart,
  type BackfillStatus,
  BackfillStore,
  Backfills,
  type CatalogueState,
  LiveProjection,
} from './contract.js';

/** A deletion that arrives after a page was read is remembered for 14 days only. Writing the page
 * long before that keeps the deleted subject out. */
const pageLifetimeMs = 5 * 60 * 1000;
const reportInterval = '5 seconds';
const abandonedAfter = { seconds: 30 };
const storeResultInterval = '5 seconds';
const restartFailedAfter = { minutes: 5 };
const pageRetries = {
  schedule: Schedule.min([Schedule.exponential('1 second'), Schedule.spaced('30 seconds')]),
  times: 8,
};
const writers = 8;

class PageFailed extends Schema.TaggedError<PageFailed>()('PageFailed', {
  failure: Schema.Literals(['source-unavailable', 'catalogue-unavailable', 'rejected-fact']),
  cause: Schema.optionalKey(Schema.Defect()),
}) {}

function pageFailureDetails(cause: unknown): Record<string, string | number> {
  if (typeof cause === 'string') return { reason: cause };
  let current: unknown = cause;
  for (let depth = 0; depth < 6 && typeof current === 'object' && current !== null; depth++) {
    const fields: Record<string, string | number> = {};
    if ('name' in current && typeof current.name === 'string') fields.errorName = current.name;
    if ('statusCode' in current && typeof current.statusCode === 'number')
      fields.statusCode = current.statusCode;
    if ('errorType' in current && typeof current.errorType === 'string')
      fields.errorType = current.errorType;
    if ('category' in current && typeof current.category === 'string')
      fields.category = current.category;
    if ('status' in current && typeof current.status === 'number') fields.status = current.status;
    if ('code' in current && typeof current.code === 'string') fields.code = current.code;
    if (
      fields.statusCode !== undefined ||
      fields.errorType !== undefined ||
      fields.category !== undefined ||
      (!('cause' in current) && Object.keys(fields).length > 0)
    )
      return fields;
    if (!('cause' in current) || current.cause === undefined || current.cause === current) break;
    current = current.cause;
  }
  return {};
}

export const backfillLayer: Layer.Layer<
  Backfills,
  never,
  BackfillSources | BackfillStore | LiveProjection | ProjectCatalogue
> = Layer.effect(
  Backfills,
  Effect.gen(function* () {
    const sources = yield* BackfillSources;
    const store = yield* BackfillStore;
    const live = yield* LiveProjection;
    const project = yield* ProjectCatalogue;
    const scope = yield* Effect.scope;
    const state = yield* Ref.make<CatalogueState>(
      store.caughtUp ? 'complete' : store.required.length > 0 ? 'backfilling' : 'catching-up'
    );
    /** The sources that this process is running. */
    const active = new Set<string>();
    const names = [...new Set([...store.required, ...sources.map(({ name }) => name)])];
    const now = Effect.map(DateTime.now, DateTime.formatIso);

    const write = Effect.fnUntraced(function* (
      change: BackfillPage['changes'][number],
      readAt: number
    ) {
      const age = (yield* Clock.currentTimeMillis) - readAt;
      if (age >= pageLifetimeMs)
        return yield* new PageFailed({ failure: 'catalogue-unavailable', cause: 'expired-page' });
      const outcome = yield* project
        .record(change)
        .pipe(
          Effect.mapError((cause) => new PageFailed({ failure: 'catalogue-unavailable', cause }))
        );
      if (outcome._tag === 'Rejected') return yield* new PageFailed({ failure: 'rejected-fact' });
    });

    /** Every attempt reads the page again, so a retry never writes what an earlier one read. */
    const transferPage = Effect.fn('catalogue.backfill.page')(function* (
      source: BackfillSource,
      cursor: string | undefined,
      visited: ReadonlySet<string>
    ) {
      const readAt = yield* Clock.currentTimeMillis;
      const page = yield* source
        .read(cursor)
        .pipe(Effect.mapError((cause) => new PageFailed({ failure: 'source-unavailable', cause })));
      if (page.next !== undefined && visited.has(page.next))
        return yield* new PageFailed({ failure: 'source-unavailable', cause: 'repeated-cursor' });
      yield* Effect.forEach(page.changes, (change) => write(change, readAt), {
        concurrency: writers,
        discard: true,
      });
      return page;
    });

    const transfer = Effect.fnUntraced(function* (
      source: BackfillSource,
      progress: Ref.Ref<BackfillProgress>
    ) {
      const visited = new Set<string>();
      let cursor: string | undefined;
      do {
        if (cursor !== undefined) visited.add(cursor);
        const page: BackfillPage = yield* transferPage(source, cursor, visited).pipe(
          Effect.tapError((error) =>
            Effect.logWarning('Backfill page failed', {
              failure: error.failure,
              ...pageFailureDetails(error.cause),
            })
          ),
          Effect.retry({ ...pageRetries, while: (error) => error.failure !== 'rejected-fact' })
        );
        yield* Ref.update(progress, ({ pages, facts }) => ({
          pages: pages + 1,
          facts: facts + page.changes.length,
        }));
        cursor = page.next;
      } while (cursor !== undefined);
    });

    const run = Effect.fn('catalogue.backfill.run')(
      function* (source: BackfillSource, id: string) {
        const progress = yield* Ref.make<BackfillProgress>({ pages: 0, facts: 0 });
        const report = Effect.fnUntraced(function* (result?: {
          readonly failure?: BackfillFailure;
        }) {
          return yield* store.report(
            source.name,
            { id, now: yield* now, ...(yield* Ref.get(progress)) },
            result
          );
        });
        const replaced = Effect.sleep(reportInterval).pipe(
          Effect.andThen(report()),
          Effect.catch((error) =>
            Effect.logWarning('Backfill progress was not stored', error).pipe(Effect.as(true))
          ),
          Effect.repeat({ while: (current) => current }),
          Effect.as({ _tag: 'Replaced' as const })
        );
        const finished = transfer(source, progress).pipe(
          Effect.as({ _tag: 'Finished' as const, result: {} }),
          Effect.catch((error) =>
            Effect.succeed({ _tag: 'Finished' as const, result: { failure: error.failure } })
          ),
          Effect.catchDefect((defect) =>
            Effect.logError('Backfill hit a defect', defect).pipe(
              Effect.as({
                _tag: 'Finished' as const,
                result: { failure: 'internal-error' as const },
              })
            )
          )
        );
        const end:
          | { readonly _tag: 'Replaced' }
          | { readonly _tag: 'Finished'; readonly result: { readonly failure?: BackfillFailure } } =
          yield* Effect.raceFirst(finished, replaced);
        // A result that can't be stored yet is still valid, because live events keep it current.
        const current =
          end._tag === 'Finished' &&
          (yield* report(end.result).pipe(
            Effect.tapError((error) => Effect.logWarning('Backfill result was not stored', error)),
            Effect.retry(Schedule.spaced(storeResultInterval))
          ));
        if (!current) return yield* Effect.logWarning('Another run replaced this backfill');
        const summary = { ...(yield* Ref.get(progress)), ...end.result };
        yield* end.result.failure === undefined
          ? Effect.logInfo('Backfill completed', summary)
          : Effect.logError('Backfill failed', summary);
      },
      (effect, source, id) =>
        effect.pipe(
          Effect.catchCause((cause) => Effect.logError('Backfill stopped', cause)),
          Effect.annotateLogs({ 'backfill.source': source.name, 'backfill.run': id })
        )
    );

    const start = Effect.fn('catalogue.backfill.start')(function* (
      name: string
    ): Effect.fn.Return<BackfillStart, Effect.Error<ReturnType<BackfillStore['claim']>>> {
      const source = sources.find((candidate) => candidate.name === name);
      if (source === undefined) return { _tag: 'UnknownSource' };
      // An outage of the store makes a live run look abandoned.
      if (active.has(name)) return { _tag: 'AlreadyRunning' };
      active.add(name);
      const release = Effect.sync(() => active.delete(name));
      const id = crypto.randomUUID();
      const instant = yield* DateTime.now;
      const claimed = yield* store
        .claim(name, {
          id,
          now: DateTime.formatIso(instant),
          abandonedBefore: DateTime.formatIso(DateTime.subtract(instant, abandonedAfter)),
        })
        .pipe(Effect.onError(() => release));
      if (!claimed) {
        yield* release;
        return { _tag: 'AlreadyRunning' };
      }
      yield* Effect.forkIn(run(source, id).pipe(Effect.ensuring(release)), scope);
      return { _tag: 'Started' };
    });

    const mayRestart = Effect.fnUntraced(function* (record: BackfillRecord | undefined) {
      if (record?.run?.state !== 'failed') return true;
      const threshold = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, restartFailedAfter)
      );
      return (record.run.finishedAt ?? '') <= threshold;
    });

    const advance = Effect.fn('catalogue.backfill.advance')(function* () {
      if ((yield* Ref.get(state)) === 'complete') return;
      const records = yield* store.records(store.required);
      const incomplete = store.required.filter(
        (name) => records.get(name)?.completedAt === undefined
      );
      for (const name of incomplete) if (yield* mayRestart(records.get(name))) yield* start(name);
      if (incomplete.length > 0) return;
      yield* Ref.set(state, 'catching-up');
      yield* live.catchUp();
      yield* store.markCaughtUp(yield* now);
      yield* Ref.set(state, 'complete');
      yield* Effect.logInfo('Catalogue is complete');
    });

    return Backfills.of({
      catalogue: () => Ref.get(state),
      start: Effect.fnUntraced(function* ({ operator }, source) {
        const started = yield* start(source);
        yield* Effect.logInfo('An operator asked for a backfill', {
          operator,
          source,
          outcome: started._tag,
        });
        return started;
      }),
      advance,
      status: Effect.fn('catalogue.backfill.status')(function* () {
        const records = yield* store.records(names);
        return names.map(
          (source): BackfillStatus => ({
            source,
            required: store.required.includes(source),
            ...records.get(source),
          })
        );
      }),
    });
  })
);
