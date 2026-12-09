import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import {
  Admission,
  Quota,
  QuotaUnavailable,
  admissionLayer as makeAdmissionLayer,
} from '../src/capabilities/admission/index.js';
import {
  memoryQuotaLayer,
  quietAdmissionTelemetry,
  recordingAdmissionTelemetry,
} from './helpers/quota.js';
import { capabilityTests } from './helpers/tags.js';

const fallback = { capacity: 100000, refillMs: 60000, maxVisitors: 10000 };
const policy = { fallback, enabled: true, limit: 2, windowMs: 1000 };
const layer = admissionLayer(policy).pipe(Layer.provide(memoryQuotaLayer));
describe('request admission', capabilityTests, () => {
  it.effect('charges resolved cost and 100 points for inspection rejection without refunds', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      expect(yield* admission.admit('weighted', { _tag: 'Valid', cost: 150 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 150,
      });
      expect(yield* admission.admit('weighted', { _tag: 'Rejected' })).toMatchObject({
        _tag: 'Allowed',
        remaining: 50,
      });
      expect(yield* admission.admit('weighted', { _tag: 'Valid', cost: 60 })).toMatchObject({
        _tag: 'Limited',
      });
      expect(yield* admission.admit('weighted', { _tag: 'Valid', cost: 50 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      expect(yield* admission.admit('weighted', { _tag: 'Valid', cost: 0 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    }).pipe(
      Effect.provide(
        admissionLayer({ enabled: true, limit: 300, windowMs: 1000, fallback }).pipe(
          Layer.provide(memoryQuotaLayer)
        )
      )
    )
  );
  it.effect('refills cost continuously and bases retry on the missing points', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      yield* admission.admit('refill', { _tag: 'Valid', cost: 300 });
      yield* TestClock.adjust('250 millis');
      expect(yield* admission.admit('refill', { _tag: 'Valid', cost: 150 })).toEqual({
        _tag: 'Limited',
        retryAfter: 250,
      });
      expect(yield* admission.admit('refill', { _tag: 'Valid', cost: 75 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('2 seconds');
      expect(yield* admission.admit('refill', { _tag: 'Valid', cost: 300 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    }).pipe(
      Effect.provide(
        admissionLayer({ enabled: true, limit: 300, windowMs: 1000, fallback }).pipe(
          Layer.provide(memoryQuotaLayer)
        )
      )
    )
  );
  it.effect('passes the configured policy to the quota adapter and forwards its decisions', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      expect(yield* admission.admit('visitor', { _tag: 'Valid', cost: 1 })).toEqual({
        _tag: 'Allowed',
        remaining: 1,
        reset: 500,
      });
      expect(yield* admission.admit('visitor', { _tag: 'Valid', cost: 1 })).toEqual({
        _tag: 'Allowed',
        remaining: 0,
        reset: 1000,
      });
      expect(yield* admission.admit('visitor', { _tag: 'Valid', cost: 1 })).toEqual({
        _tag: 'Limited',
        retryAfter: 500,
      });
      yield* TestClock.adjust('1 second');
      expect(yield* admission.admit('visitor', { _tag: 'Valid', cost: 1 })).toEqual({
        _tag: 'Allowed',
        remaining: 1,
        reset: 1500,
      });
    }).pipe(Effect.provide(layer))
  );
  it.effect('passes visitor keys to independently provided quota adapters', () =>
    Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const admission = yield* Admission;
        yield* Effect.all(
          [
            admission.admit('a', { _tag: 'Valid', cost: 1 }),
            admission.admit('a', { _tag: 'Valid', cost: 1 }),
          ],
          {
            concurrency: 'unbounded',
          }
        );
        expect(yield* admission.admit('a', { _tag: 'Valid', cost: 1 })).toMatchObject({
          _tag: 'Limited',
        });
        expect(yield* admission.admit('b', { _tag: 'Valid', cost: 1 })).toMatchObject({
          _tag: 'Allowed',
          remaining: 1,
        });
      }).pipe(Effect.provide(layer));
      expect(
        yield* Admission.use((admission) => admission.admit('a', { _tag: 'Valid', cost: 1 })).pipe(
          Effect.provide(Layer.fresh(layer))
        )
      ).toMatchObject({ _tag: 'Allowed', remaining: 1 });
    })
  );
  it.effect('does not consume a quota when disabled', () =>
    Effect.gen(function* () {
      const disabled = admissionLayer({ ...policy, enabled: false }).pipe(
        Layer.provide(
          Layer.succeed(Quota, {
            take: () => Effect.die('must not consume'),
          })
        )
      );
      expect(
        yield* Admission.use((admission) =>
          admission.admit('visitor', { _tag: 'Valid', cost: 1 })
        ).pipe(Effect.provide(disabled))
      ).toEqual({
        _tag: 'Allowed',
        remaining: 2,
        reset: 1000,
      });
    })
  );
});

describe('degraded admission', capabilityTests, () => {
  it.effect('charges local weighted cost, refills, and resumes shared state without merging', () =>
    Effect.gen(function* () {
      let available = false;
      const sharedCosts: number[] = [];
      const admission = yield* Admission.pipe(
        Effect.provide(
          admissionLayer({
            enabled: true,
            limit: 1000,
            windowMs: 1000,
            fallback: { capacity: 300, refillMs: 1000, maxVisitors: 2 },
          }).pipe(
            Layer.provide(
              Layer.succeed(Quota, {
                take: (_visitor, _limit, _period, cost) =>
                  available
                    ? Effect.sync(() => {
                        sharedCosts.push(cost);
                        return { _tag: 'Allowed', remaining: 1000 - cost, reset: 1000 };
                      })
                    : Effect.fail(new QuotaUnavailable({ reason: 'unavailable' })),
              })
            )
          )
        )
      );
      expect(yield* admission.admit('a', { _tag: 'Valid', cost: 200 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 100,
        limit: 300,
      });
      expect(yield* admission.admit('a', { _tag: 'Valid', cost: 200 })).toMatchObject({
        _tag: 'Limited',
        retryAfter: 334,
        limit: 300,
      });
      expect(yield* admission.admit('a', { _tag: 'Rejected' })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('500 millis');
      expect(yield* admission.admit('a', { _tag: 'Valid', cost: 150 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      available = true;
      expect(yield* admission.admit('a', { _tag: 'Valid', cost: 300 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 700,
      });
      expect(sharedCosts).toEqual([300]);
    })
  );
  it.effect(
    'bounds local identities without evicting depleted budgets and expires full buckets',
    () =>
      Effect.gen(function* () {
        const admission = yield* Admission;
        expect(yield* admission.admit('a', { _tag: 'Valid', cost: 100 })).toMatchObject({
          _tag: 'Allowed',
        });
        expect(yield* admission.admit('b', { _tag: 'Valid', cost: 100 })).toMatchObject({
          _tag: 'Saturated',
        });
        expect(yield* admission.admit('a', { _tag: 'Valid', cost: 100 })).toMatchObject({
          _tag: 'Limited',
        });
        yield* TestClock.adjust('1 second');
        expect(yield* admission.admit('b', { _tag: 'Valid', cost: 100 })).toMatchObject({
          _tag: 'Allowed',
        });
      }).pipe(
        Effect.provide(
          admissionLayer({
            enabled: true,
            limit: 1000,
            windowMs: 1000,
            fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
          }).pipe(
            Layer.provide(
              Layer.succeed(Quota, {
                take: () => Effect.fail(new QuotaUnavailable({ reason: 'command_failure' })),
              })
            )
          )
        )
      )
  );
});

it.effect(
  'uses independent per-replica outage state and never falls back on command saturation',
  () =>
    Effect.gen(function* () {
      let saturated = false;
      const localLayer = admissionLayer({
        ...policy,
        fallback: { capacity: 100, refillMs: 1000, maxVisitors: 2 },
      }).pipe(
        Layer.provide(
          Layer.succeed(Quota, {
            take: () =>
              saturated
                ? Effect.succeed({ _tag: 'Saturated' })
                : Effect.fail(new QuotaUnavailable({ reason: 'unavailable' })),
          })
        )
      );
      const a = yield* Admission.pipe(Effect.provide(Layer.fresh(localLayer)));
      const b = yield* Admission.pipe(Effect.provide(Layer.fresh(localLayer)));
      saturated = true;
      expect(yield* a.admit('same', { _tag: 'Rejected' })).toEqual({ _tag: 'Saturated' });
      saturated = false;
      expect(yield* a.admit('same', { _tag: 'Rejected' })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      expect(yield* a.admit('same', { _tag: 'Rejected' })).toMatchObject({ _tag: 'Limited' });
      expect(yield* b.admit('same', { _tag: 'Rejected' })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    }),
  capabilityTests
);

const unavailableQuota = Layer.succeed(Quota, {
  take: () => Effect.fail(new QuotaUnavailable({ reason: 'unavailable' })),
});

describe('local admission budgets', capabilityTests, () => {
  it.effect('admits known visitors and free requests while local state is full', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      expect(yield* admission.admit('free', { _tag: 'Valid', cost: 0 })).toEqual({
        _tag: 'Allowed',
        remaining: 100,
        reset: 0,
        limit: 100,
      });
      expect(yield* admission.admit('known', { _tag: 'Valid', cost: 50 })).toEqual({
        _tag: 'Allowed',
        remaining: 50,
        reset: 500,
        limit: 100,
      });
      expect(yield* admission.admit('known', { _tag: 'Valid', cost: 30 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 20,
      });
      expect(yield* admission.admit('free', { _tag: 'Valid', cost: 0 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 100,
      });
      expect(yield* admission.admit('new', { _tag: 'Valid', cost: 10 })).toEqual({
        _tag: 'Saturated',
      });
    }).pipe(
      Effect.provide(
        admissionLayer({
          enabled: true,
          limit: 1000,
          windowMs: 1000,
          fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
        }).pipe(Layer.provide(unavailableQuota))
      )
    )
  );
  it.effect('keeps a partly refilled budget when reclaiming local state', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      yield* admission.admit('depleted', { _tag: 'Valid', cost: 100 });
      yield* TestClock.adjust('600 millis');
      expect(yield* admission.admit('depleted', { _tag: 'Valid', cost: 60 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('400 millis');
      expect(yield* admission.admit('depleted', { _tag: 'Valid', cost: 100 })).toEqual({
        _tag: 'Limited',
        retryAfter: 600,
        limit: 100,
      });
      expect(yield* admission.admit('new', { _tag: 'Valid', cost: 10 })).toEqual({
        _tag: 'Saturated',
      });
    }).pipe(
      Effect.provide(
        admissionLayer({
          enabled: true,
          limit: 1000,
          windowMs: 1000,
          fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
        }).pipe(Layer.provide(unavailableQuota))
      )
    )
  );
  it.effect('reclaims a refilled budget after a second when a full refill takes longer', () =>
    Effect.gen(function* () {
      const admission = yield* Admission;
      yield* TestClock.adjust('5 millis');
      expect(yield* admission.admit('refilled', { _tag: 'Valid', cost: 10 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 90,
      });
      expect(yield* admission.admit('new', { _tag: 'Valid', cost: 10 })).toEqual({
        _tag: 'Saturated',
      });
      yield* TestClock.adjust('1 second');
      expect(yield* admission.admit('new', { _tag: 'Valid', cost: 10 })).toMatchObject({
        _tag: 'Allowed',
        remaining: 90,
      });
    }).pipe(
      Effect.provide(
        admissionLayer({
          enabled: true,
          limit: 1000,
          windowMs: 1000,
          fallback: { capacity: 100, refillMs: 10000, maxVisitors: 1 },
        }).pipe(Layer.provide(unavailableQuota))
      )
    )
  );
});

describe('admission transitions', capabilityTests, () => {
  it.effect('records shared charges and denials but not free requests', () =>
    Effect.gen(function* () {
      const telemetry = recordingAdmissionTelemetry();
      const admission = yield* Admission.pipe(
        Effect.provide(
          makeAdmissionLayer({ enabled: true, limit: 300, windowMs: 1000, fallback }).pipe(
            Layer.provide(Layer.merge(memoryQuotaLayer, telemetry.layer))
          )
        )
      );
      yield* admission.admit('visitor', { _tag: 'Valid', cost: 150 });
      yield* admission.admit('visitor', { _tag: 'Rejected' });
      yield* admission.admit('visitor', { _tag: 'Valid', cost: 60 });
      yield* admission.admit('visitor', { _tag: 'Valid', cost: 0 });
      expect(telemetry.events).toEqual([
        { _tag: 'Charged', points: 150, mode: 'shared' },
        { _tag: 'Charged', points: 100, mode: 'shared' },
        { _tag: 'Denied', mode: 'shared' },
      ]);
    })
  );
  it.effect('records each fallback with its reason, local decisions and one recovery', () =>
    Effect.gen(function* () {
      const telemetry = recordingAdmissionTelemetry();
      let shared: QuotaUnavailable['reason'] | 'saturated' | 'available' = 'unavailable';
      const admission = yield* Admission.pipe(
        Effect.provide(
          makeAdmissionLayer({
            enabled: true,
            limit: 1000,
            windowMs: 1000,
            fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
          }).pipe(
            Layer.provide(
              Layer.merge(
                telemetry.layer,
                Layer.succeed(Quota, {
                  take: (_visitor, _limit, _period, cost) =>
                    shared === 'available'
                      ? Effect.succeed({ _tag: 'Allowed', remaining: 1000 - cost, reset: 1000 })
                      : shared === 'saturated'
                        ? Effect.succeed({ _tag: 'Saturated' })
                        : Effect.fail(new QuotaUnavailable({ reason: shared })),
                })
              )
            )
          )
        )
      );
      yield* admission.admit('a', { _tag: 'Valid', cost: 60 });
      shared = 'command_failure';
      yield* admission.admit('a', { _tag: 'Valid', cost: 60 });
      shared = 'disabled';
      yield* admission.admit('b', { _tag: 'Valid', cost: 10 });
      shared = 'saturated';
      yield* admission.admit('a', { _tag: 'Valid', cost: 10 });
      shared = 'available';
      yield* admission.admit('a', { _tag: 'Valid', cost: 10 });
      yield* admission.admit('a', { _tag: 'Valid', cost: 10 });
      expect(telemetry.events).toEqual([
        { _tag: 'Fallback', reason: 'unavailable' },
        { _tag: 'Charged', points: 60, mode: 'local' },
        { _tag: 'Fallback', reason: 'command_failure' },
        { _tag: 'Denied', mode: 'local' },
        { _tag: 'Fallback', reason: 'disabled' },
        { _tag: 'LocalStateSaturated' },
        { _tag: 'Charged', points: 10, mode: 'shared' },
        { _tag: 'Recovery' },
        { _tag: 'Charged', points: 10, mode: 'shared' },
      ]);
    })
  );
  it.effect('records that admission is disabled instead of a charge', () =>
    Effect.gen(function* () {
      const telemetry = recordingAdmissionTelemetry();
      const admission = yield* Admission.pipe(
        Effect.provide(
          makeAdmissionLayer({ ...policy, enabled: false }).pipe(
            Layer.provide(Layer.merge(memoryQuotaLayer, telemetry.layer))
          )
        )
      );
      yield* admission.admit('visitor', { _tag: 'Valid', cost: 1 });
      expect(telemetry.events).toEqual([{ _tag: 'Disabled' }]);
    })
  );
});

function admissionLayer(policy: Parameters<typeof makeAdmissionLayer>[0]) {
  return makeAdmissionLayer(policy).pipe(Layer.provide(quietAdmissionTelemetry));
}
