import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { expect } from 'vitest';
import type { BackfillStore } from '../../src/capabilities/backfill/index.js';

const at = (time: string) => `2026-01-01T00:${time}.000Z`;
const claim = (id: string, now: string, abandonedBefore = at('00:00')) => ({
  id,
  now,
  abandonedBefore,
});

/** Cases every store of backfill runs must satisfy. Each case gets a new catalogue that requires
 * the `profiles` backfill and also knows the optional `extras`. */
export function backfillStoreContract(acquire: Effect.Effect<BackfillStore, unknown, Scope.Scope>) {
  const record = (store: BackfillStore, source = 'profiles') =>
    store.records([source]).pipe(Effect.map((records) => records.get(source)));

  it.effect('requires its backfills and knows no runs at first', () =>
    Effect.gen(function* () {
      const store = yield* acquire;
      expect(store.required).toEqual(['profiles']);
      expect((yield* store.records(['profiles', 'extras'])).size).toBe(0);
      expect((yield* store.records([])).size).toBe(0);
    })
  );

  it.effect('gives a source to one run at a time', () =>
    Effect.gen(function* () {
      const store = yield* acquire;
      const claims = yield* Effect.all(
        ['a', 'b', 'c'].map((id) => store.claim('profiles', claim(id, at('01:00')))),
        { concurrency: 'unbounded' }
      );
      expect(claims.filter(Boolean)).toHaveLength(1);
      expect(yield* store.claim('extras', claim('d', at('01:00')))).toBe(true);
      expect(yield* record(store)).toEqual({
        run: { state: 'running', startedAt: at('01:00'), pages: 0, facts: 0 },
      });
    })
  );

  it.effect('replaces a run that stopped reporting and ignores it afterwards', () =>
    Effect.gen(function* () {
      const store = yield* acquire;
      yield* store.claim('profiles', claim('old', at('01:00')));
      yield* store.report('profiles', { id: 'old', now: at('02:00'), pages: 3, facts: 30 });
      expect(yield* store.claim('profiles', claim('new', at('02:20'), at('01:59')))).toBe(false);
      expect(yield* store.claim('profiles', claim('new', at('02:30'), at('02:00')))).toBe(true);
      expect(
        yield* store.report('profiles', { id: 'old', now: at('02:31'), pages: 4, facts: 40 }, {})
      ).toBe(false);
      expect(yield* record(store)).toEqual({
        run: { state: 'running', startedAt: at('02:30'), pages: 0, facts: 0 },
      });
    })
  );

  it.effect('keeps a completion while a later run fails', () =>
    Effect.gen(function* () {
      const store = yield* acquire;
      yield* store.claim('profiles', claim('first', at('01:00')));
      expect(
        yield* store.report('profiles', { id: 'first', now: at('02:00'), pages: 1, facts: 5 }, {})
      ).toBe(true);
      const completed = {
        state: 'completed',
        startedAt: at('01:00'),
        finishedAt: at('02:00'),
        pages: 1,
        facts: 5,
      };
      expect(yield* record(store)).toEqual({ run: completed, completedAt: at('02:00') });
      yield* store.markCaughtUp(['profiles'], at('03:00'));
      yield* store.markCaughtUp(['profiles'], at('04:00'));
      yield* store.claim('profiles', claim('second', at('05:00')));
      yield* store.report(
        'profiles',
        { id: 'second', now: at('06:00'), pages: 0, facts: 0 },
        { failure: 'source-unavailable' }
      );
      expect(yield* record(store)).toEqual({
        run: {
          state: 'failed',
          startedAt: at('05:00'),
          finishedAt: at('06:00'),
          failure: 'source-unavailable',
          pages: 0,
          facts: 0,
        },
        completedAt: at('02:00'),
        caughtUpAt: at('03:00'),
      });
      expect(yield* store.claim('profiles', claim('third', at('07:00')))).toBe(true);
      expect((yield* record(store))?.run).toEqual({
        state: 'running',
        startedAt: at('07:00'),
        pages: 0,
        facts: 0,
      });
    })
  );

  it.effect('does not mark an incomplete source as caught up', () =>
    Effect.gen(function* () {
      const store = yield* acquire;
      yield* store.claim('profiles', claim('a', at('01:00')));
      yield* store.markCaughtUp(['profiles'], at('02:00'));
      expect(yield* record(store)).not.toHaveProperty('caughtUpAt');
    })
  );
}
