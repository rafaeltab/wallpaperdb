import { describe, expect, it } from '@effect/vitest';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { Quota } from '../src/capabilities/admission/index.js';
import { admissionContract } from './dsl/contracts/admission-contract.js';
import { gatewayDsl } from './dsl/index.js';
import { capabilityTests } from './tags.js';

describe('Admission domain contract (in-process driver)', capabilityTests, () => {
  admissionContract((options) => gatewayDsl.admission.inProcessDriver(options));
});

describe('request admission', capabilityTests, () => {
  it.effect('charges resolved cost and 100 points for inspection rejection without refunds', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess({
        enabled: true,
        limit: 300,
        windowMs: 1000,
        fallback: gatewayDsl.admission.defaultFallback,
      });

      expect(yield* admission.charge('weighted', 150)).toMatchObject({
        _tag: 'Allowed',
        remaining: 150,
      });
      expect(yield* admission.rejectInspection('weighted')).toMatchObject({
        _tag: 'Allowed',
        remaining: 50,
      });
      expect(yield* admission.charge('weighted', 60)).toMatchObject({ _tag: 'Limited' });
      expect(yield* admission.charge('weighted', 50)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      expect(yield* admission.charge('weighted', 0)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    })
  );

  it.effect('refills cost continuously and bases retry on the missing points', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess({
        enabled: true,
        limit: 300,
        windowMs: 1000,
        fallback: gatewayDsl.admission.defaultFallback,
      });

      yield* admission.charge('refill', 300);
      yield* TestClock.adjust('250 millis');
      expect(yield* admission.charge('refill', 150)).toEqual({
        _tag: 'Limited',
        retryAfter: 250,
      });
      expect(yield* admission.charge('refill', 75)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('2 seconds');
      expect(yield* admission.charge('refill', 300)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    })
  );

  it.effect('passes the configured policy to the quota adapter and forwards its decisions', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess();

      expect(yield* admission.charge('visitor', 1)).toEqual({
        _tag: 'Allowed',
        remaining: 1,
        reset: 500,
      });
      expect(yield* admission.charge('visitor', 1)).toEqual({
        _tag: 'Allowed',
        remaining: 0,
        reset: 1000,
      });
      expect(yield* admission.charge('visitor', 1)).toEqual({
        _tag: 'Limited',
        retryAfter: 500,
      });
      yield* TestClock.adjust('1 second');
      expect(yield* admission.charge('visitor', 1)).toEqual({
        _tag: 'Allowed',
        remaining: 1,
        reset: 1500,
      });
    })
  );

  it.effect('passes visitor keys to independently provided quota adapters', () =>
    Effect.gen(function* () {
      const built = gatewayDsl.admission.layer();
      const firstReplica = yield* gatewayDsl.admission.freshReplica(built);
      yield* Effect.all([firstReplica.charge('a', 1), firstReplica.charge('a', 1)], {
        concurrency: 'unbounded',
      });
      expect(yield* firstReplica.charge('a', 1)).toMatchObject({ _tag: 'Limited' });
      expect(yield* firstReplica.charge('b', 1)).toMatchObject({
        _tag: 'Allowed',
        remaining: 1,
      });

      const secondReplica = yield* gatewayDsl.admission.freshReplica(built);
      expect(yield* secondReplica.charge('a', 1)).toMatchObject({
        _tag: 'Allowed',
        remaining: 1,
      });
    })
  );

  it.effect('does not consume a quota when disabled', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess(
        { ...gatewayDsl.admission.defaultPolicy, enabled: false },
        { quota: Layer.succeed(Quota, { take: () => Effect.die('must not consume') }) }
      );

      expect(yield* admission.charge('visitor', 1)).toEqual({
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
      const quota = gatewayDsl.admission.controllableQuota('unavailable');
      const admission = yield* gatewayDsl.admission.inProcess(
        {
          enabled: true,
          limit: 1000,
          windowMs: 1000,
          fallback: { capacity: 300, refillMs: 1000, maxVisitors: 2 },
        },
        { quota: quota.layer }
      );

      expect(yield* admission.charge('a', 200)).toMatchObject({
        _tag: 'Allowed',
        remaining: 100,
        limit: 300,
      });
      expect(yield* admission.charge('a', 200)).toMatchObject({
        _tag: 'Limited',
        retryAfter: 334,
        limit: 300,
      });
      expect(yield* admission.rejectInspection('a')).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('500 millis');
      expect(yield* admission.charge('a', 150)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });

      quota.mode = 'available';
      expect(yield* admission.charge('a', 300)).toMatchObject({
        _tag: 'Allowed',
        remaining: 700,
      });
      expect(quota.sharedCosts).toEqual([300]);
    })
  );

  it.effect(
    'bounds local identities without evicting depleted budgets and expires full buckets',
    () =>
      Effect.gen(function* () {
        const quota = gatewayDsl.admission.controllableQuota('command_failure');
        const admission = yield* gatewayDsl.admission.inProcess(
          {
            enabled: true,
            limit: 1000,
            windowMs: 1000,
            fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
          },
          { quota: quota.layer }
        );

        expect(yield* admission.charge('a', 100)).toMatchObject({ _tag: 'Allowed' });
        expect(yield* admission.charge('b', 100)).toMatchObject({ _tag: 'Saturated' });
        expect(yield* admission.charge('a', 100)).toMatchObject({ _tag: 'Limited' });
        yield* TestClock.adjust('1 second');
        expect(yield* admission.charge('b', 100)).toMatchObject({ _tag: 'Allowed' });
      })
  );
});

it.effect(
  'uses independent per-replica outage state and never falls back on command saturation',
  () =>
    Effect.gen(function* () {
      const quota = gatewayDsl.admission.controllableQuota('unavailable');
      const built = gatewayDsl.admission.layer(
        {
          ...gatewayDsl.admission.defaultPolicy,
          fallback: { capacity: 100, refillMs: 1000, maxVisitors: 2 },
        },
        { quota: quota.layer }
      );
      const replicaA = yield* gatewayDsl.admission.freshReplica(built);
      const replicaB = yield* gatewayDsl.admission.freshReplica(built);

      quota.mode = 'saturated';
      expect(yield* replicaA.rejectInspection('same')).toEqual({ _tag: 'Saturated' });

      quota.mode = 'unavailable';
      expect(yield* replicaA.rejectInspection('same')).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      expect(yield* replicaA.rejectInspection('same')).toMatchObject({ _tag: 'Limited' });
      expect(yield* replicaB.rejectInspection('same')).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
    }),
  capabilityTests
);

describe('local admission budgets', capabilityTests, () => {
  const localPolicy = {
    enabled: true,
    limit: 1000,
    windowMs: 1000,
    fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
  };

  it.effect(
    'reports budget and reset to known visitors and free requests while local state is full',
    () =>
      Effect.gen(function* () {
        const admission = yield* gatewayDsl.admission.inProcess(localPolicy, {
          quota: gatewayDsl.admission.unavailableQuota,
        });

        expect(yield* admission.charge('free', 0)).toEqual({
          _tag: 'Allowed',
          remaining: 100,
          reset: 0,
          limit: 100,
        });
        expect(yield* admission.charge('known', 50)).toEqual({
          _tag: 'Allowed',
          remaining: 50,
          reset: 500,
          limit: 100,
        });
        expect(yield* admission.charge('known', 30)).toMatchObject({
          _tag: 'Allowed',
          remaining: 20,
        });
        expect(yield* admission.charge('free', 0)).toMatchObject({
          _tag: 'Allowed',
          remaining: 100,
        });
        expect(yield* admission.charge('new', 10)).toEqual({ _tag: 'Saturated' });
      })
  );

  it.effect('keeps a partly refilled budget when reclaiming local state', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess(localPolicy, {
        quota: gatewayDsl.admission.unavailableQuota,
      });

      yield* admission.charge('depleted', 100);
      yield* TestClock.adjust('600 millis');
      expect(yield* admission.charge('depleted', 60)).toMatchObject({
        _tag: 'Allowed',
        remaining: 0,
      });
      yield* TestClock.adjust('400 millis');
      expect(yield* admission.charge('depleted', 100)).toEqual({
        _tag: 'Limited',
        retryAfter: 600,
        limit: 100,
      });
      expect(yield* admission.charge('new', 10)).toEqual({ _tag: 'Saturated' });
    })
  );
});

describe('admission transitions', capabilityTests, () => {
  it.effect('records shared charges and denials but not free requests', () =>
    Effect.gen(function* () {
      const admission = yield* gatewayDsl.admission.inProcess(
        {
          enabled: true,
          limit: 300,
          windowMs: 1000,
          fallback: gatewayDsl.admission.defaultFallback,
        },
        { recordTelemetry: true }
      );

      yield* admission.charge('visitor', 150);
      yield* admission.rejectInspection('visitor');
      yield* admission.charge('visitor', 60);
      yield* admission.charge('visitor', 0);

      expect(admission.events).toHaveLength(3);
      expect(admission.events).toEqual(
        expect.arrayContaining([
          { _tag: 'Charged', points: 150, mode: 'shared' },
          { _tag: 'Charged', points: 100, mode: 'shared' },
          { _tag: 'Denied', mode: 'shared' },
        ])
      );
    })
  );

  it.effect('records each fallback with its reason, local decisions and one recovery', () =>
    Effect.gen(function* () {
      const quota = gatewayDsl.admission.controllableQuota('unavailable');
      const admission = yield* gatewayDsl.admission.inProcess(
        {
          enabled: true,
          limit: 1000,
          windowMs: 1000,
          fallback: { capacity: 100, refillMs: 1000, maxVisitors: 1 },
        },
        { quota: quota.layer, recordTelemetry: true }
      );

      yield* admission.charge('a', 60);
      quota.mode = 'command_failure';
      yield* admission.charge('a', 60);
      quota.mode = 'disabled';
      yield* admission.charge('b', 10);
      quota.mode = 'saturated';
      yield* admission.charge('a', 10);

      // A saturated shared quota answered, but it is not a recovery. The port states no order.
      expect(admission.events).toHaveLength(6);
      expect(admission.events).toEqual(
        expect.arrayContaining([
          { _tag: 'Fallback', reason: 'unavailable' },
          { _tag: 'Charged', points: 60, mode: 'local' },
          { _tag: 'Fallback', reason: 'command_failure' },
          { _tag: 'Denied', mode: 'local' },
          { _tag: 'Fallback', reason: 'disabled' },
          { _tag: 'LocalStateSaturated' },
        ])
      );

      quota.mode = 'available';
      yield* admission.charge('a', 10);
      // The request that recovers adds its shared charge and one recovery, in no stated order.
      expect(admission.events).toHaveLength(8);
      expect(admission.events).toContainEqual({ _tag: 'Charged', points: 10, mode: 'shared' });
      expect(admission.events).toContainEqual({ _tag: 'Recovery' });

      yield* admission.charge('a', 10);
      // The next shared request adds its charge and no second recovery.
      expect(admission.events).toHaveLength(9);
      expect(admission.events.filter((event) => event._tag === 'Recovery')).toHaveLength(1);
      expect(
        admission.events.filter((event) => event._tag === 'Charged' && event.mode === 'shared')
      ).toEqual([
        { _tag: 'Charged', points: 10, mode: 'shared' },
        { _tag: 'Charged', points: 10, mode: 'shared' },
      ]);
    })
  );
});
