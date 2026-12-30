import { it } from '@effect/vitest';
import { DateTime, Deferred, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect } from 'vitest';
import {
  type BackfillPage,
  BackfillSourceUnavailable,
  LiveProjectionUnavailable,
} from '../src/capabilities/backfill/index.js';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { backfillOperatorContract } from './dsl/contracts/backfill-operator-contract.js';
import { backfillStoreContract } from './dsl/contracts/backfill-store-contract.js';
import { buildVersionedProfile as profile } from './dsl/domain/catalogue.js';
import {
  buildProfileDeleted as deleted,
  buildProfilePublished as published,
} from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { ControlledBackfillStore } from './dsl/protocols/controlled-backfills.js';
import { ControlledCatalogueStore } from './dsl/protocols/controlled-catalogue.js';
import { capabilityTests, drivingAdapterUnitTests } from './tags.js';

describe('Backfill operator contract (in-process driver)', capabilityTests, () => {
  backfillOperatorContract((options) => gatewayDsl.backfills.inProcessOperatorDriver(options));
});

describe('Controlled backfill runs', capabilityTests, () => {
  backfillStoreContract(gatewayDsl.backfills.controlledStore());
});

describe('Catalogue backfill', capabilityTests, () => {
  it.effect('waits for the live events of a new catalogue that requires no backfill', () =>
    Effect.gen(function* () {
      const caughtUp = yield* Deferred.make<void>();
      const dsl = yield* gatewayDsl.backfills.inProcess({
        required: [],
        read: () => Effect.die('nothing asks for this backfill'),
        live: { catchUp: () => Deferred.await(caughtUp) },
      });

      yield* dsl.expectCatalogueState('catching-up');
      yield* Effect.forkChild(dsl.backfills.advance());
      yield* TestClock.adjust('1 minute');
      yield* dsl.expectCatalogueState('catching-up');

      yield* Deferred.succeed(caughtUp, undefined);
      yield* TestClock.adjust(1);
      yield* dsl.expectCatalogueState('complete');
      expect(yield* dsl.status).toEqual({ source: 'profiles', required: false });
    })
  );

  it.effect('writes every page, then waits for the live events before it is complete', () =>
    Effect.gen(function* () {
      const caughtUp = yield* Deferred.make<void>();
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: gatewayDsl.backfills.profilePagesOf(
          new Map(['a', 'b', 'c', 'd', 'e'].map((id) => [id, 1])),
          2
        ),
        live: { catchUp: () => Deferred.await(caughtUp) },
      });

      yield* dsl.expectCatalogueState('backfilling');
      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      for (const id of ['a', 'b', 'c', 'd', 'e']) {
        yield* dsl.expectProfileVersion(id, 1);
      }
      yield* dsl.expectCatalogueState('backfilling');
      yield* dsl.expectBackfillCompleted({ required: true, pages: 3, facts: 5 });

      const advancing = yield* Effect.forkChild(dsl.backfills.advance());
      yield* TestClock.adjust(1);
      yield* dsl.expectCatalogueState('catching-up');
      yield* Deferred.succeed(caughtUp, undefined);
      yield* TestClock.adjust(1);
      expect(advancing.pollUnsafe()).toBeDefined();
      yield* dsl.expectCatalogueState('complete');
    })
  );

  it.effect('stays complete after a restart, without another backfill or catch-up', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      const first = yield* gatewayDsl.backfills.inProcess({
        store,
        read: gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 2),
      });
      yield* first.backfills.advance();
      yield* TestClock.adjust(1);
      yield* first.backfills.advance();
      yield* first.expectCatalogueState('complete');

      const second = yield* gatewayDsl.backfills.inProcess({
        store,
        read: () => Effect.die('completed before'),
        live: { catchUp: () => Effect.die('caught up before') },
      });
      yield* second.expectCatalogueState('complete');
      yield* second.backfills.advance();
      yield* second.expectCatalogueState('complete');
    })
  );

  it.effect('stays incomplete while the live events cannot be inspected', () =>
    Effect.gen(function* () {
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: gatewayDsl.backfills.profilePagesOf(new Map(), 2),
        live: {
          catchUp: () => Effect.fail(new LiveProjectionUnavailable({ cause: 'controlled' })),
        },
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      expect(yield* Effect.flip(dsl.backfills.advance())).toBeInstanceOf(LiveProjectionUnavailable);
      yield* dsl.expectCatalogueState('catching-up');
    })
  );

  it.effect('does not undo a newer live update or a deletion', () =>
    Effect.gen(function* () {
      const catalogue = new ControlledCatalogueStore();
      const dsl = yield* gatewayDsl.backfills.inProcess({
        catalogue,
        read: () =>
          Effect.gen(function* () {
            const page = { changes: [published(profile('a', 2)), published(profile('b', 2))] };
            yield* catalogue.record(published(profile('a', 3)));
            yield* catalogue.record(deleted('b', 3));
            return page;
          }),
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      yield* dsl.expectProfileVersion('a', 3);
      yield* dsl.expectProfileAbsent('b');
    })
  );

  describe('never writes a page that could be older than a tombstone', () => {
    /** `erased` is deleted right after the first read, and its tombstone is already gone. */
    const erasure = () => {
      const catalogue = new ControlledCatalogueStore();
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
        yield* catalogue.record(deleted('erased', 2));
        yield* catalogue.removeStoredUntil(DateTime.formatIso(yield* DateTime.now));
      });
      return { catalogue, profiles, forget };
    };

    it.effect('when the read was slow', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        const read = gatewayDsl.backfills.profilePagesOf(profiles, 100);
        let reads = 0;
        const dsl = yield* gatewayDsl.backfills.inProcess({
          catalogue,
          read: (cursor) =>
            Effect.gen(function* () {
              const page = yield* read(cursor);
              if (++reads === 1) yield* forget.pipe(Effect.andThen(Effect.sleep('5 minutes')));
              return page;
            }),
        });

        yield* dsl.backfills.advance();
        yield* TestClock.adjust('6 minutes');
        yield* dsl.expectBackfillCompleted({ facts: 8 });
        expect(reads).toBe(2);
        yield* dsl.expectProfileAbsent('erased');
      })
    );

    it.effect('when earlier writes of the page paused the run', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        let paused = 0;
        const dsl = yield* gatewayDsl.backfills.inProcess({
          catalogue,
          read: gatewayDsl.backfills.profilePagesOf(profiles, 100),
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

        yield* dsl.backfills.advance();
        yield* TestClock.adjust('6 minutes');
        yield* dsl.expectBackfillCompleted({ facts: 8 });
        yield* dsl.expectProfileAbsent('erased');
      })
    );

    it.effect('when the page is retried', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        let failed = false;
        const dsl = yield* gatewayDsl.backfills.inProcess({
          catalogue,
          read: gatewayDsl.backfills.profilePagesOf(profiles, 100),
          beforeWrite: () =>
            Effect.suspend(() => {
              if (failed) return Effect.undefined;
              failed = true;
              return forget.pipe(
                Effect.andThen(Effect.fail(new ProjectionUnavailable({ cause: 'controlled' })))
              );
            }),
        });

        yield* dsl.backfills.advance();
        yield* TestClock.adjust('1 minute');
        yield* dsl.expectBackfillCompleted({ facts: 8 });
        yield* dsl.expectProfileAbsent('erased');
      })
    );

    it.effect('when another process resumes the backfill', () =>
      Effect.gen(function* () {
        const { catalogue, profiles, forget } = erasure();
        const store = new ControlledBackfillStore(['profiles']);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const stopped = yield* gatewayDsl.backfills.inProcess({
              store,
              catalogue,
              read: gatewayDsl.backfills.profilePagesOf(profiles, 100),
              beforeWrite: () => Effect.never,
            });
            yield* stopped.backfills.advance();
            yield* TestClock.adjust(1);
          })
        );
        yield* forget;

        const cursors: (string | undefined)[] = [];
        const read = gatewayDsl.backfills.profilePagesOf(profiles, 100);
        const dsl = yield* gatewayDsl.backfills.inProcess({
          store,
          catalogue,
          read: (cursor) => {
            cursors.push(cursor);
            return read(cursor);
          },
        });
        yield* dsl.backfills.advance();
        expect(cursors).toEqual([]);
        yield* TestClock.adjust('30 seconds');
        yield* dsl.backfills.advance();
        yield* TestClock.adjust(1);
        expect(cursors).toEqual([undefined]);
        yield* dsl.expectBackfillCompleted({ facts: 8 });
        yield* dsl.expectProfileAbsent('erased');
      })
    );

    it.effect('but writes a page that is still young enough', () =>
      Effect.gen(function* () {
        const read = gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 100);
        let reads = 0;
        const dsl = yield* gatewayDsl.backfills.inProcess({
          read: (cursor) => {
            reads++;
            return Effect.sleep('4 minutes').pipe(Effect.andThen(read(cursor)));
          },
        });

        yield* dsl.backfills.advance();
        yield* TestClock.adjust('4 minutes');
        expect(reads).toBe(1);
        yield* dsl.expectProfileVersion('a', 1);
      })
    );
  });

  it.effect('survives a short outage of the owning service', () =>
    Effect.gen(function* () {
      const read = gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 2);
      let outages = 3;
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: (cursor) =>
          outages-- > 0
            ? Effect.fail(new BackfillSourceUnavailable({ cause: 'controlled' }))
            : read(cursor),
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('1 minute');
      yield* dsl.expectBackfillCompleted({ facts: 1 });
    })
  );

  it.effect('fails visibly in a long outage and starts again by itself', () =>
    Effect.gen(function* () {
      const read = gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 2);
      let available = false;
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: (cursor) =>
          available
            ? read(cursor)
            : Effect.fail(new BackfillSourceUnavailable({ cause: 'controlled' })),
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('5 minutes');
      yield* dsl.expectBackfillFailed('source-unavailable');
      yield* dsl.expectCatalogueState('backfilling');

      available = true;
      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      yield* dsl.expectBackfillFailed();

      yield* TestClock.adjust('5 minutes');
      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      yield* dsl.expectBackfillCompleted();
    })
  );

  it.effect('keeps its own run through an outage of the run records', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      const read = gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 2);
      let reads = 0;
      const dsl = yield* gatewayDsl.backfills.inProcess({
        store,
        read: (cursor) => {
          reads++;
          return Effect.sleep('1 minute').pipe(Effect.andThen(read(cursor)));
        },
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('10 seconds');
      store.available = false;
      // The transfer ends during the outage, so its result can't be stored at once either.
      yield* TestClock.adjust('5 minutes');
      store.available = true;
      yield* dsl.backfills.advance();
      yield* dsl.expectStartOutcome('profiles', 'AlreadyRunning');
      yield* TestClock.adjust('5 seconds');
      yield* dsl.expectBackfillCompleted({ facts: 1 });
      expect(reads).toBe(1);
    })
  );

  it.effect('shows a run that ended in a defect as failed', () =>
    Effect.gen(function* () {
      let reads = 0;
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: () => {
          reads++;
          return Effect.die(new Error('controlled defect'));
        },
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('1 minute');
      yield* dsl.expectBackfillFailed('internal-error');
      yield* dsl.backfills.advance();
      yield* TestClock.adjust(1);
      expect(reads).toBe(1);
    })
  );

  it.effect('fails at once when the catalogue rejects a fact', () =>
    Effect.gen(function* () {
      let reads = 0;
      const page: BackfillPage = { changes: [published(profile('a', 1))] };
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: () =>
          Effect.sync(() => {
            reads++;
            return page;
          }),
        beforeWrite: () => Effect.succeed({ _tag: 'Rejected', reason: 'invalid-projection' }),
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('1 minute');
      yield* dsl.expectBackfillFailed('rejected-fact');
      expect(reads).toBe(1);
    })
  );

  it.effect('fails instead of reading the same pages forever', () =>
    Effect.gen(function* () {
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: () => Effect.succeed({ changes: [], next: 'same' }),
      });

      yield* dsl.backfills.advance();
      yield* TestClock.adjust('5 minutes');
      yield* dsl.expectBackfillFailed('source-unavailable', { pages: 1 });
    })
  );

  it.effect('lets an operator start a source again, but only once at a time', () =>
    Effect.gen(function* () {
      const dsl = yield* gatewayDsl.backfills.inProcess({
        required: [],
        read: () => Effect.sleep('1 minute').pipe(Effect.as({ changes: [] })),
      });

      yield* dsl.expectStartOutcome('unknown', 'UnknownSource');
      yield* dsl.expectStartOutcome('profiles', 'Started');
      yield* dsl.backfills.advance();
      yield* TestClock.adjust('50 seconds');
      yield* dsl.expectStartOutcome('profiles', 'AlreadyRunning');
      yield* dsl.expectCatalogueState('complete');
      yield* TestClock.adjust('10 seconds');
      yield* dsl.expectBackfillCompleted();
      yield* dsl.expectStartOutcome('profiles', 'Started');
    })
  );

  it.effect('stops a run that another replica replaced', () =>
    Effect.gen(function* () {
      const store = new ControlledBackfillStore(['profiles']);
      let interrupted = false;
      const dsl = yield* gatewayDsl.backfills.inProcess({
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

      yield* dsl.backfills.advance();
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
      const dsl = yield* gatewayDsl.backfills.inProcess({
        read: gatewayDsl.backfills.profilePagesOf(new Map([['a', 1]]), 2),
        live: {
          catchUp: () =>
            Effect.suspend(() =>
              ++attempts === 1 ? Effect.die('controlled defect') : Effect.void
            ),
        },
      });

      yield* dsl.startSupervisor();
      yield* TestClock.adjust('10 seconds');
      yield* dsl.expectCatalogueState('complete');
      yield* dsl.expectProfileVersion('a', 1);
      expect(attempts).toBe(2);
    })
  );
});
