import { it } from '@effect/vitest';
import { DateTime, Deferred, Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import { backfillSupervisorLayer } from '../src/adapters/backfill-supervisor/index.js';
import {
  type BackfillPage,
  type BackfillSource,
  BackfillSources,
  BackfillSourceUnavailable,
  BackfillStore,
  Backfills,
  backfillLayer,
  LiveProjection,
  LiveProjectionUnavailable,
  type BackfillStore as Store,
} from '../src/capabilities/backfill/index.js';
import {
  type ProjectionChange,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import { backfillStoreContract } from './helpers/backfill-store-contract.js';
import { ControlledBackfillStore } from './helpers/controlled-backfills.js';
import { ControlledProfiles } from './helpers/controlled-profiles.js';
import { deleted, profile, published } from './helpers/profile-tombstone-contract.js';
import { capabilityTests, drivingAdapterUnitTests } from './helpers/tags.js';

type Read = BackfillSource['read'];

/** Pages of the Profiles that exist when the page is read. */
function pagesOf(profiles: Map<string, number>, size: number): Read {
  return (cursor) =>
    Effect.sync(() => {
      const ids = [...profiles.keys()].sort().filter((id) => cursor === undefined || id > cursor);
      const page = ids.slice(0, size);
      const next = ids.length > size ? page.at(-1) : undefined;
      return {
        changes: page.map((id) => published(profile(id, profiles.get(id) ?? 1))),
        ...(next === undefined ? {} : { next }),
      };
    });
}

const operator = { operator: 'operator' };

const setup = Effect.fnUntraced(function* (options: {
  readonly read: Read;
  readonly required?: readonly string[];
  readonly catalogue?: ControlledProfiles;
  readonly store?: Store;
  readonly live?: LiveProjection;
  readonly beforeWrite?: (
    change: ProjectionChange
  ) => Effect.Effect<ProjectionWrite | undefined, ProjectionUnavailable>;
}) {
  const catalogue = options.catalogue ?? new ControlledProfiles();
  const store = options.store ?? new ControlledBackfillStore(options.required ?? ['profiles']);
  const projectionStore: ProjectionStore = {
    apply: (change) =>
      (options.beforeWrite?.(change) ?? Effect.undefined).pipe(
        Effect.flatMap((write) => (write ? Effect.succeed(write) : catalogue.apply(change)))
      ),
  };
  const layer = backfillLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(BackfillSources, [{ name: 'profiles', read: options.read }]),
        Layer.succeed(BackfillStore, store),
        Layer.succeed(LiveProjection, options.live ?? { catchUp: () => Effect.void }),
        projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, projectionStore)))
      )
    )
  );
  const services = yield* Layer.build(layer);
  const backfills = yield* Backfills.pipe(Effect.provide(services));
  return {
    backfills,
    catalogue,
    services,
    status: backfills.status(operator).pipe(Effect.map(([status]) => status)),
  };
});

describe('Controlled backfill runs', capabilityTests, () => {
  backfillStoreContract(Effect.sync(() => new ControlledBackfillStore(['profiles'])));
});

describe('Catalogue backfill', capabilityTests, () => {
  it.effect('waits for the live events of a new catalogue that requires no backfill', () =>
    Effect.gen(function* () {
      const caughtUp = yield* Deferred.make<void>();
      const { backfills, status } = yield* setup({
        required: [],
        read: () => Effect.die('nothing asks for this backfill'),
        live: { catchUp: () => Deferred.await(caughtUp) },
      });
      expect(yield* backfills.catalogue()).toBe('catching-up');
      yield* Effect.forkChild(backfills.advance());
      yield* TestClock.adjust('1 minute');
      expect(yield* backfills.catalogue()).toBe('catching-up');
      yield* Deferred.succeed(caughtUp, undefined);
      yield* TestClock.adjust(1);
      expect(yield* backfills.catalogue()).toBe('complete');
      expect(yield* status).toEqual({ source: 'profiles', required: false });
    })
  );

  it.effect('writes every page, then waits for the live events before it is complete', () =>
    Effect.gen(function* () {
      const caughtUp = yield* Deferred.make<void>();
      const { backfills, catalogue, status } = yield* setup({
        read: pagesOf(new Map(['a', 'b', 'c', 'd', 'e'].map((id) => [id, 1])), 2),
        live: { catchUp: () => Deferred.await(caughtUp) },
      });
      expect(yield* backfills.catalogue()).toBe('backfilling');
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      for (const id of ['a', 'b', 'c', 'd', 'e'])
        expect((yield* catalogue.read(id))?.version, id).toBe(1);
      expect(yield* backfills.catalogue()).toBe('backfilling');
      expect(yield* status).toMatchObject({
        required: true,
        run: { state: 'completed', pages: 3, facts: 5 },
      });
      const advancing = yield* Effect.forkChild(backfills.advance());
      yield* TestClock.adjust(1);
      expect(yield* backfills.catalogue()).toBe('catching-up');
      yield* Deferred.succeed(caughtUp, undefined);
      yield* TestClock.adjust(1);
      expect(advancing.pollUnsafe()).toBeDefined();
      expect(yield* backfills.catalogue()).toBe('complete');
    })
  );

  it.effect('stays complete after a restart, without another backfill or catch-up', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      const first = yield* setup({ store, read: pagesOf(new Map([['a', 1]]), 2) });
      yield* first.backfills.advance();
      yield* TestClock.adjust(1);
      yield* first.backfills.advance();
      expect(yield* first.backfills.catalogue()).toBe('complete');
      const second = yield* setup({
        store,
        read: () => Effect.die('completed before'),
        live: { catchUp: () => Effect.die('caught up before') },
      });
      expect(yield* second.backfills.catalogue()).toBe('complete');
      yield* second.backfills.advance();
      expect(yield* second.backfills.catalogue()).toBe('complete');
    })
  );

  it.effect('stays incomplete while the live events cannot be inspected', () =>
    Effect.gen(function* () {
      const { backfills } = yield* setup({
        read: pagesOf(new Map(), 2),
        live: {
          catchUp: () => Effect.fail(new LiveProjectionUnavailable({ cause: 'controlled' })),
        },
      });
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      expect(yield* Effect.flip(backfills.advance())).toBeInstanceOf(LiveProjectionUnavailable);
      expect(yield* backfills.catalogue()).toBe('catching-up');
    })
  );

  it.effect('does not undo a newer live update or a deletion', () =>
    Effect.gen(function* () {
      const catalogue = new ControlledProfiles();
      const { backfills } = yield* setup({
        catalogue,
        read: () =>
          Effect.gen(function* () {
            const page = { changes: [published(profile('a', 2)), published(profile('b', 2))] };
            yield* catalogue.apply(published(profile('a', 3)));
            yield* catalogue.apply(deleted('b', 3));
            return page;
          }),
      });
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      expect((yield* catalogue.read('a'))?.version).toBe(3);
      expect(yield* catalogue.read('b')).toBeNull();
    })
  );

  describe('never writes a page that could be older than a tombstone', () => {
    /** `erased` is deleted right after the first read, and its tombstone is already gone. */
    const erasure = () => {
      const catalogue = new ControlledProfiles();
      const profiles = new Map([
        ['blocks-1', 1],
        ['blocks-2', 1],
        ['blocks-3', 1],
        ['blocks-4', 1],
        ['blocks-5', 1],
        ['blocks-6', 1],
        ['blocks-7', 1],
        ['blocks-8', 1],
        ['erased', 1],
      ]);
      const forget = Effect.gen(function* () {
        profiles.delete('erased');
        yield* catalogue.apply(deleted('erased', 2));
        yield* catalogue.removeStoredUntil(DateTime.formatIso(yield* DateTime.now));
      });
      return { catalogue, profiles, forget };
    };

    it.effect('when the read was slow', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        const read = pagesOf(profiles, 100);
        let reads = 0;
        const { backfills, status } = yield* setup({
          catalogue,
          read: (cursor) =>
            Effect.gen(function* () {
              const page = yield* read(cursor);
              if (++reads === 1) yield* forget.pipe(Effect.andThen(Effect.sleep('5 minutes')));
              return page;
            }),
        });
        yield* backfills.advance();
        yield* TestClock.adjust('6 minutes');
        expect((yield* status).run).toMatchObject({ state: 'completed', facts: 8 });
        expect(reads).toBe(2);
        expect(yield* catalogue.read('erased')).toBeNull();
      })
    );

    it.effect('when earlier writes of the page paused the run', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        let paused = 0;
        const { backfills, status } = yield* setup({
          catalogue,
          read: pagesOf(profiles, 100),
          beforeWrite: (change) =>
            Effect.suspend(() => {
              if (change._tag !== 'ProfilePublished' || paused === 8) return Effect.undefined;
              paused++;
              return (paused === 8 ? forget : Effect.void).pipe(
                Effect.andThen(Effect.sleep('5 minutes')),
                Effect.as(undefined)
              );
            }),
        });
        yield* backfills.advance();
        yield* TestClock.adjust('6 minutes');
        expect((yield* status).run).toMatchObject({ state: 'completed', facts: 8 });
        expect(yield* catalogue.read('erased')).toBeNull();
      })
    );

    it.effect('when the page is retried', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        let failed = false;
        const { backfills, status } = yield* setup({
          catalogue,
          read: pagesOf(profiles, 100),
          beforeWrite: () =>
            Effect.suspend(() => {
              if (failed) return Effect.undefined;
              failed = true;
              return forget.pipe(
                Effect.andThen(Effect.fail(new ProjectionUnavailable({ cause: 'controlled' })))
              );
            }),
        });
        yield* backfills.advance();
        yield* TestClock.adjust('1 minute');
        expect((yield* status).run).toMatchObject({ state: 'completed', facts: 8 });
        expect(yield* catalogue.read('erased')).toBeNull();
      })
    );

    it.effect('when another process resumes the backfill', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        const store = new ControlledBackfillStore(['profiles']);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stopped = yield* setup({
              store,
              catalogue,
              read: pagesOf(profiles, 100),
              beforeWrite: () => Effect.never,
            });
            yield* stopped.backfills.advance();
            yield* TestClock.adjust(1);
          })
        );
        yield* forget;
        const cursors: (string | undefined)[] = [];
        const read = pagesOf(profiles, 100);
        const { backfills, status } = yield* setup({
          store,
          catalogue,
          read: (cursor) => {
            cursors.push(cursor);
            return read(cursor);
          },
        });
        yield* backfills.advance();
        expect(cursors).toEqual([]);
        yield* TestClock.adjust('30 seconds');
        yield* backfills.advance();
        yield* TestClock.adjust(1);
        expect(cursors).toEqual([undefined]);
        expect((yield* status).run).toMatchObject({ state: 'completed', facts: 8 });
        expect(yield* catalogue.read('erased')).toBeNull();
      })
    );

    it.effect('but writes a page that is still young enough', () =>
      Effect.gen(function* () {
        const read = pagesOf(new Map([['a', 1]]), 100);
        let reads = 0;
        const { backfills, catalogue } = yield* setup({
          read: (cursor) => {
            reads++;
            return Effect.sleep('4 minutes').pipe(Effect.andThen(read(cursor)));
          },
        });
        yield* backfills.advance();
        yield* TestClock.adjust('4 minutes');
        expect(reads).toBe(1);
        expect((yield* catalogue.read('a'))?.version).toBe(1);
      })
    );
  });

  it.effect('survives a short outage of the owning service', () =>
    Effect.gen(function* () {
      const read = pagesOf(new Map([['a', 1]]), 2);
      let outages = 3;
      const { backfills, status } = yield* setup({
        read: (cursor) =>
          outages-- > 0
            ? Effect.fail(new BackfillSourceUnavailable({ cause: 'controlled' }))
            : read(cursor),
      });
      yield* backfills.advance();
      yield* TestClock.adjust('1 minute');
      expect((yield* status).run).toMatchObject({ state: 'completed', facts: 1 });
    })
  );

  it.effect('fails visibly in a long outage and starts again by itself', () =>
    Effect.gen(function* () {
      const read = pagesOf(new Map([['a', 1]]), 2);
      let available = false;
      const { backfills, status } = yield* setup({
        read: (cursor) =>
          available
            ? read(cursor)
            : Effect.fail(new BackfillSourceUnavailable({ cause: 'controlled' })),
      });
      yield* backfills.advance();
      yield* TestClock.adjust('5 minutes');
      expect((yield* status).run).toMatchObject({
        state: 'failed',
        failure: 'source-unavailable',
      });
      expect(yield* backfills.catalogue()).toBe('backfilling');
      available = true;
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      expect((yield* status).run?.state).toBe('failed');
      yield* TestClock.adjust('5 minutes');
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      expect((yield* status).run?.state).toBe('completed');
    })
  );

  it.effect('keeps its own run through an outage of the run records', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      const read = pagesOf(new Map([['a', 1]]), 2);
      let reads = 0;
      const { backfills, status } = yield* setup({
        store,
        read: (cursor) => {
          reads++;
          return Effect.sleep('1 minute').pipe(Effect.andThen(read(cursor)));
        },
      });
      yield* backfills.advance();
      yield* TestClock.adjust('10 seconds');
      store.available = false;
      // The transfer ends during the outage, so its result can't be stored at once either.
      yield* TestClock.adjust('5 minutes');
      store.available = true;
      yield* backfills.advance();
      expect(yield* backfills.start(operator, 'profiles')).toEqual({ _tag: 'AlreadyRunning' });
      yield* TestClock.adjust('5 seconds');
      expect((yield* status).run).toMatchObject({ state: 'completed', facts: 1 });
      expect(reads).toBe(1);
    })
  );

  it.effect('shows a run that ended in a defect as failed', () =>
    Effect.gen(function* () {
      let reads = 0;
      const { backfills, status } = yield* setup({
        read: () => {
          reads++;
          return Effect.die(new Error('controlled defect'));
        },
      });
      yield* backfills.advance();
      yield* TestClock.adjust('1 minute');
      expect((yield* status).run).toMatchObject({ state: 'failed', failure: 'internal-error' });
      yield* backfills.advance();
      yield* TestClock.adjust(1);
      expect(reads).toBe(1);
    })
  );

  it.effect('fails at once when the catalogue rejects a fact', () =>
    Effect.gen(function* () {
      let reads = 0;
      const page: BackfillPage = { changes: [published(profile('a', 1))] };
      const { backfills, status } = yield* setup({
        read: () =>
          Effect.sync(() => {
            reads++;
            return page;
          }),
        beforeWrite: () => Effect.succeed({ _tag: 'Rejected' }),
      });
      yield* backfills.advance();
      yield* TestClock.adjust('1 minute');
      expect((yield* status).run).toMatchObject({ state: 'failed', failure: 'rejected-fact' });
      expect(reads).toBe(1);
    })
  );

  it.effect('fails instead of reading the same pages forever', () =>
    Effect.gen(function* () {
      const { backfills, status } = yield* setup({
        read: () => Effect.succeed({ changes: [], next: 'same' }),
      });
      yield* backfills.advance();
      yield* TestClock.adjust('5 minutes');
      expect((yield* status).run).toMatchObject({
        state: 'failed',
        failure: 'source-unavailable',
        pages: 1,
      });
    })
  );

  it.effect('lets an operator start a source again, but only once at a time', () =>
    Effect.gen(function* () {
      const { backfills, status } = yield* setup({
        required: [],
        read: () => Effect.sleep('1 minute').pipe(Effect.as({ changes: [] })),
      });
      expect(yield* backfills.start(operator, 'unknown')).toEqual({ _tag: 'UnknownSource' });
      expect(yield* backfills.start(operator, 'profiles')).toEqual({ _tag: 'Started' });
      yield* backfills.advance();
      yield* TestClock.adjust('50 seconds');
      expect(yield* backfills.start(operator, 'profiles')).toEqual({ _tag: 'AlreadyRunning' });
      expect(yield* backfills.catalogue()).toBe('complete');
      yield* TestClock.adjust('10 seconds');
      expect((yield* status).run?.state).toBe('completed');
      expect(yield* backfills.start(operator, 'profiles')).toEqual({ _tag: 'Started' });
    })
  );

  it.effect('stops a run that another replica replaced', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      let interrupted = false;
      const { backfills } = yield* setup({
        store,
        read: () =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted = true;
              })
            )
          ),
      });
      yield* backfills.advance();
      yield* store.claim('profiles', {
        id: 'other',
        now: '2026-01-01T00:00:00.000Z',
        abandonedBefore: '2026-01-01T00:00:00.000Z',
      });
      yield* TestClock.adjust('5 seconds');
      expect(interrupted).toBe(true);
    })
  );
});

describe('Backfill supervision', drivingAdapterUnitTests, () => {
  it.effect('works towards a complete catalogue without an operator', () =>
    Effect.gen(function* () {
      let attempts = 0;
      const { services, backfills, catalogue } = yield* setup({
        read: pagesOf(new Map([['a', 1]]), 2),
        live: {
          catchUp: () =>
            Effect.suspend(() =>
              ++attempts === 1 ? Effect.die('controlled defect') : Effect.void
            ),
        },
      });
      yield* Layer.build(
        backfillSupervisorLayer.pipe(Layer.provide(Layer.succeedContext(services)))
      );
      yield* TestClock.adjust('10 seconds');
      expect(yield* backfills.catalogue()).toBe('complete');
      expect((yield* catalogue.read('a'))?.version).toBe(1);
      expect(attempts).toBe(2);
    })
  );
});
