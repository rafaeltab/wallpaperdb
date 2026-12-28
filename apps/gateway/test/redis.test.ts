import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { admissionTelemetryLayer } from '../src/adapters/admission-telemetry/index.js';
import { redisQuotaLayer } from '../src/adapters/redis/index.js';
import {
  Admission,
  type AdmissionResult,
  admissionLayer,
  type QuotaUnavailable,
} from '../src/capabilities/admission/index.js';
import { gatewayDsl } from './dsl/index.js';
import { Tally } from './dsl/protocols/change-signal.js';
import { EmptyCatalogue } from './dsl/protocols/http-fixture.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from './tags.js';

const redis = gatewayDsl.redis.cluster();
beforeAll(() => redis.start());
afterAll(() => redis.stop());

describe('quota storage contract', drivenAdapterIntegrationTests, () => {
  it('atomically counts charged points and distinct charged identities across replicas', async () => {
    const a = await redis.startReplica();
    const b = await redis.startReplica();
    const control = redis.controlClient();
    try {
      await control.del(
        'graphql:quota:usage',
        'graphql:quota:usage:ips',
        'graphql:quota:usage:invalid'
      );
      const results = await Effect.runPromise(
        Effect.all(
          Array.from({ length: 8 }, (_, i) =>
            (i % 2 ? a : b).quota.take('usage-shared', 300, 60000000, 100)
          ),
          { concurrency: 'unbounded' }
        )
      );
      expect(results.filter((result) => result._tag === 'Allowed')).toHaveLength(3);
      await b.take('usage-other', 1000, 60000, 20);
      await a.take('usage-zero', 1000, 60000, 0);

      await a.expectUsageAvailable({ points: 320, activeIps: 2 });
      await b.expectUsageAvailable({ points: 320, activeIps: 2 });
      expect(await control.pttl('graphql:quota:usage')).toBeGreaterThan(0);
      expect(await control.pttl('graphql:quota:usage:ips')).toBeGreaterThan(0);
    } finally {
      control.disconnect();
      await a.dispose();
      await b.dispose();
    }
  });

  it('discards previous-minute usage, including when idle, and starts a fresh distinct estimate', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    try {
      const [seconds] = await control.time();
      const previousMinute = Math.floor(Number(seconds) / 60) * 60 - 60;
      await control.hset('graphql:quota:usage', 'minute', previousMinute, 'points', 9999);
      await control.del('graphql:quota:usage:ips');
      await control.pfadd('graphql:quota:usage:ips', 'previous-ip');

      await adapter.expectUsageAvailable({ points: 0, activeIps: 0 });
      await adapter.take('usage-new-minute', 1000, 60000, 25);
      await adapter.expectUsageAvailable({ points: 25, activeIps: 1 });
    } finally {
      control.disconnect();
      await adapter.dispose();
    }
  });

  it('keeps admitted cost charged when telemetry storage fails and marks the mean unavailable', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    try {
      await adapter.take('usage-corruption', 1000, 60000000, 100);
      await control.del('graphql:quota:usage:ips');
      await control.set('graphql:quota:usage:ips', 'not-a-hyperloglog');

      await adapter.expectAllowed('usage-corruption', 1000, 60000000, 100, { remaining: 800 });
      await adapter.expectUsageUnavailable();
      expect(Number(await control.hget('graphql:quota:usage', 'points'))).toBeGreaterThan(0);
    } finally {
      await control.del(
        'graphql:quota:usage',
        'graphql:quota:usage:ips',
        'graphql:quota:usage:invalid'
      );
      control.disconnect();
      await adapter.dispose();
    }
  });

  it('reports usage unavailable on outage and recovers without inventing local fleet usage', async () => {
    const bridge = await redis.startProxy();
    const adapter = await redis.startReplica(bridge.port);
    try {
      await adapter.expectUsageAvailable();
      bridge.disconnect();
      await adapter.expectUsageEventuallyUnavailable();
      bridge.restore();
      await adapter.expectUsageEventuallyAvailable({ timeout: 5000 });
    } finally {
      await adapter.dispose();
      await bridge.close();
    }
  });

  it('refills continuously and denies weighted reservations without debiting the balance', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    try {
      await adapter.expectAllowed('weighted-refill', 1000, 100000, 800, { remaining: 200 });
      const denied = await adapter.expectRateLimited('weighted-refill', 1000, 100000, 500);
      expect(denied.retryAfter).toBeGreaterThan(29000);
      expect(denied.retryAfter).toBeLessThanOrEqual(30000);
      await adapter.expectAllowed('weighted-refill', 1000, 100000, 200, { remaining: 0 });

      const [seconds, micros] = await control.time();
      const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
      await control.hset('graphql:quota:weighted-refill', 'updated', now - 50000, 'tokens', 0);
      await adapter.expectAllowed('weighted-refill', 1000, 100000, 400, { remaining: 100 });
      expect(await control.pttl('graphql:quota:weighted-refill')).toBeGreaterThan(0);
    } finally {
      control.disconnect();
      await adapter.dispose();
    }
  });

  it('atomically shares weighted reservations across live Redis adapters and keeps keys isolated', async () => {
    const a = await redis.startReplica();
    const b = await redis.startReplica();
    try {
      const results = await Effect.runPromise(
        Effect.all(
          Array.from({ length: 8 }, (_, i) =>
            (i % 2 ? a : b).quota.take('shared', 300, 60000000, 100)
          ),
          { concurrency: 'unbounded' }
        )
      );
      expect(results.filter((r) => r._tag === 'Allowed')).toHaveLength(3);
      expect(results.filter((r) => r._tag === 'Limited')).toHaveLength(5);
      await b.expectAllowed('other', 3, 60000, 1, { remaining: 2 });
    } finally {
      await a.dispose();
      await b.dispose();
    }
  });

  it('reports typed unavailability when Redis is disabled or unreachable', async () => {
    const observed = redis.observeQuotaMetrics();
    try {
      for (const enabled of [false, true]) {
        const adapter = await redis.startReplica(1, enabled);
        try {
          for (let i = 0; i < 3; i++) {
            await adapter.expectUnavailable('unavailable', 1, 60000, 1);
          }
        } finally {
          await adapter.dispose();
        }
      }
      expect(await observed.read()).toEqual(
        expect.arrayContaining([
          { attributes: { reason: 'disabled' }, value: 3 },
          { attributes: { reason: 'unavailable' }, value: 3 },
        ])
      );
    } finally {
      await observed.close();
    }
  });

  it('reports local saturation while Redis remains healthy and completes held commands normally', async () => {
    const bridge = await redis.startProxy();
    const adapter = await redis.startReplica(bridge.port);
    const control = redis.controlClient();
    const observed = redis.observeQuotaMetrics();
    let pending: Promise<Array<AdmissionResult | QuotaUnavailable>> | undefined;
    try {
      await control.ping();
      bridge.holdReplies();
      pending = Effect.runPromise(
        Effect.all(
          Array.from({ length: 64 }, () => adapter.quota.take('healthy-saturation', 100, 60000, 1)),
          { concurrency: 'unbounded' }
        )
      );
      await expect
        .poll(
          async () => Number(await control.hget('graphql:quota:healthy-saturation', 'tokens')),
          { interval: 5 }
        )
        .toBeCloseTo(36, 0);
      expect(await control.ping()).toBe('PONG');
      await adapter.expectSaturated('healthy-saturation', 100, 60000, 1);
      expect(Number(await control.hget('graphql:quota:healthy-saturation', 'tokens'))).toBeCloseTo(
        36,
        0
      );
      bridge.releaseReplies();
      const decisions = await pending;
      expect(
        decisions.every((decision) => decision._tag === 'Allowed' && decision.remaining < 100)
      ).toBe(true);
      expect(Number(await control.hget('graphql:quota:healthy-saturation', 'tokens'))).toBeCloseTo(
        36,
        0
      );
      expect(await observed.read()).toEqual([{ attributes: { reason: 'saturated' }, value: 1 }]);
    } finally {
      bridge.releaseReplies();
      await Promise.allSettled([pending]);
      control.disconnect();
      await adapter.dispose();
      await bridge.close();
      await observed.close();
    }
  });

  it('keeps cancelled commands bounded without disconnecting shared quota enforcement', async () => {
    const bridge = await redis.startProxy();
    const adapter = await redis.startReplica(bridge.port);
    const control = redis.controlClient();
    const observed = redis.observeQuotaMetrics();
    const controller = new AbortController();
    let pending: Promise<unknown> | undefined;
    try {
      await adapter.expectAllowed('cancel-other', 1, 60000, 1, { remaining: 0 });
      bridge.holdReplies();
      pending = Effect.runPromiseExit(
        Effect.all(
          Array.from({ length: 64 }, () => adapter.quota.take('cancel-held', 100, 60000, 1)),
          { concurrency: 'unbounded' }
        ),
        { signal: controller.signal }
      );
      await expect
        .poll(async () => Number(await control.hget('graphql:quota:cancel-held', 'tokens')), {
          interval: 5,
        })
        .toBeCloseTo(36, 0);
      controller.abort();
      expect(await control.ping()).toBe('PONG');
      await adapter.expectSaturated('cancel-held', 100, 60000, 1);
      expect(await observed.read()).toEqual([{ attributes: { reason: 'saturated' }, value: 1 }]);
      expect(Number(await control.hget('graphql:quota:cancel-held', 'tokens'))).toBeCloseTo(36, 0);
      bridge.releaseReplies();
      expect(await pending).toMatchObject({ _tag: 'Failure' });
      await adapter.expectRateLimited('cancel-other', 1, 60000, 1);
      expect(bridge.connections).toBe(1);
    } finally {
      bridge.releaseReplies();
      await Promise.allSettled([pending]);
      control.disconnect();
      await adapter.dispose();
      await bridge.close();
      await observed.close();
    }
  });

  it('distinguishes a failed Redis command from unavailable storage', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    const observed = redis.observeQuotaMetrics();
    try {
      await control.lpush('graphql:quota:wrong-type', 'invalid-quota-storage');
      await adapter.expectUnavailable('wrong-type', 1, 60000, 1, 'command_failure');
      expect(await observed.read()).toEqual([
        { attributes: { reason: 'command_failure' }, value: 1 },
      ]);
    } finally {
      control.disconnect();
      await adapter.dispose();
      await observed.close();
    }
  });

  it('handles corrupt quota state and recovers', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    const observed = redis.observeQuotaMetrics();
    try {
      // Corrupt stored state must fail admission storage rather than invent a balance.
      await control.set('graphql:quota:missing-expiry', '1');
      expect(await control.pttl('graphql:quota:missing-expiry')).toBe(-1);
      await adapter.expectUnavailable('missing-expiry', 1, 60000, 1, 'command_failure');
      expect(await observed.read()).toEqual([
        { attributes: { reason: 'command_failure' }, value: 1 },
      ]);
      await control.del('graphql:quota:missing-expiry');
      await adapter.expectEventuallyAllowed('missing-expiry', 1, 60000, 1, { remaining: 0 });
      await adapter.expectRateLimited('missing-expiry', 1, 60000, 1);
    } finally {
      control.disconnect();
      await adapter.dispose();
      await observed.close();
    }
  });

  it('leaves denied windows unchanged and resets after expiry', async () => {
    const adapter = await redis.startReplica();
    const control = redis.controlClient();
    try {
      await adapter.expectAllowed('window', 1, 60000, 1, { remaining: 0 });
      const ttl = await control.pttl('graphql:quota:window');
      await adapter.expectRateLimited('window', 1, 60000, 1);
      expect(await control.pttl('graphql:quota:window')).toBeLessThanOrEqual(ttl);
      await control.pexpire('graphql:quota:window', 1);
      await expect.poll(() => control.exists('graphql:quota:window')).toBe(0);
      await adapter.expectAllowed('window', 1, 60000, 1, { remaining: 0 });
    } finally {
      control.disconnect();
      await adapter.dispose();
    }
  });

  it('reports failure during a connection outage and restores distributed enforcement after reconnecting', async () => {
    const bridge = await redis.startProxy();
    const adapter = await redis.startReplica(bridge.port);
    try {
      await adapter.expectAllowed('reconnect', 1, 60000, 1, { remaining: 0 });
      bridge.disconnect();
      await adapter.expectEventuallyUnavailable('reconnect', 1, 60000, 1);
      bridge.restore();
      await adapter.expectEventuallyRateLimited('reconnect', 1, 60000, 1, { timeout: 5000 });
      await adapter.dispose();
      await bridge.openSockets.waitFor(0);
    } finally {
      await adapter.dispose();
      await bridge.close();
    }
  });

  it('retries an unavailable startup connection and begins enforcement when Redis returns', async () => {
    const bridge = await redis.startProxy();
    bridge.disconnect();
    const adapter = await redis.startReplica(bridge.port);
    try {
      await adapter.expectUnavailable('startup-outage', 1, 60000, 1);
      bridge.restore();
      await adapter.expectEventuallyAllowed(
        'startup-outage',
        1,
        60000,
        1,
        { remaining: 0 },
        { timeout: 5000 }
      );
      await adapter.expectRateLimited('startup-outage', 1, 60000, 1);
    } finally {
      await adapter.dispose();
      await bridge.close();
    }
  });

  it('bounds stalled socket work, never replays ambiguous commands, and releases the socket on scope closure', async () => {
    const bridge = await redis.startProxy();
    const adapter = await redis.startReplica(bridge.port);
    const control = redis.controlClient();
    try {
      bridge.stall();
      const decisions = await Effect.runPromise(
        Effect.all(
          Array.from({ length: 256 }, () => adapter.quota.take('stalled', 500, 60000, 1)),
          { concurrency: 'unbounded' }
        ).pipe(Effect.timeout('3 seconds'))
      );
      expect(decisions.filter((decision) => decision._tag === 'Saturated')).toHaveLength(192);
      expect(decisions.filter((decision) => decision._tag === 'QuotaUnavailable')).toHaveLength(64);
      expect(bridge.evals).toBeLessThanOrEqual(64);
      const committed = 500 - Number(await control.hget('graphql:quota:stalled', 'tokens'));
      expect(committed).toBeGreaterThan(0);
      expect(committed).toBeLessThanOrEqual(64);
      bridge.restore();
      await adapter.expectEventuallyAllowed(
        'recovered',
        1,
        60000,
        1,
        { remaining: 0 },
        { timeout: 5000 }
      );
      expect(500 - Number(await control.hget('graphql:quota:stalled', 'tokens'))).toBe(committed);
      await adapter.dispose();
      await bridge.openSockets.waitFor(0);
    } finally {
      control.disconnect();
      await adapter.dispose();
      await bridge.close();
    }
  });
});

it(
  'composes independent outage budgets with HTTP quota responses and active-work rejection',
  serviceCompositionTests,
  async () => {
    const bridge = await redis.startProxy();
    const replicas = await Promise.all(
      [0, 1].map(async () => {
        const runtime = ManagedRuntime.make(
          admissionLayer({
            enabled: true,
            limit: 1000,
            windowMs: 60000000,
            fallback: { capacity: 100, refillMs: 60000000, maxVisitors: 10 },
          }).pipe(
            Layer.provide(admissionTelemetryLayer),
            Layer.provide(
              redisQuotaLayer({
                redisEnabled: true,
                redisHost: '127.0.0.1',
                redisPort: bridge.port,
              })
            )
          )
        );
        const admission = await runtime.runPromise(Admission);
        return { runtime, admission };
      })
    );
    const release = Deferred.makeUnsafe<void>();
    const searches = new Tally('started searches');
    class SlowCatalogue extends EmptyCatalogue {
      override search() {
        return Effect.sync(() => searches.add()).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(super.search())
        );
      }
    }
    const [a, b] = replicas;
    if (!a || !b) throw new Error('Expected two replicas');
    const apps = await Promise.all(
      replicas.map(({ admission }) =>
        gatewayDsl.http.security(
          { quotaCapacity: 1000, graphqlMaxActive: 1 },
          { admission, catalogue: new SlowCatalogue() }
        )
      )
    );
    const [first, second] = apps;
    if (!first || !second) throw new Error('Expected two HTTP adapters');
    const invalid = (client: typeof first) => client.query('invalid');
    try {
      bridge.disconnect();
      await expect
        .poll(() => Effect.runPromise(a.admission.admit('probe', { _tag: 'Valid', cost: 0 })))
        .toMatchObject({ limit: 100 });
      await expect
        .poll(() => Effect.runPromise(b.admission.admit('probe', { _tag: 'Valid', cost: 0 })))
        .toMatchObject({ limit: 100 });
      const admitted = await invalid(first);
      expect(admitted.statusCode).toBe(400);
      expect(admitted.headers['x-ratelimit-cost-limit']).toBe('100');
      const limited = await invalid(first);
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toMatchObject({
        errors: [{ extensions: { code: 'RATE_LIMIT_EXCEEDED' } }],
      });
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      expect((await invalid(second)).statusCode).toBe(400);
      const pending = first.searchWallpapers({ first: 1, remoteAddress: '192.0.2.10' });
      // Start injection before waiting for the controlled backend.
      const response = pending.then((value) => value);
      await searches.waitFor(1);
      expect((await invalid(first)).statusCode).toBe(503);
      await Effect.runPromise(Deferred.succeed(release, undefined));
      expect((await response).statusCode).toBe(200);
      bridge.restore();
      await expect
        .poll(() => Effect.runPromise(a.admission.admit('probe', { _tag: 'Valid', cost: 0 })), {
          timeout: 5000,
        })
        .not.toMatchObject({ limit: 100 });
      // The first shared reservation for this HTTP identity can spend the full shared budget.
      expect((await invalid(first)).statusCode).toBe(400);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await gatewayDsl.http.closeAll();
      await Promise.all(replicas.map(({ runtime }) => runtime.dispose()));
      await bridge.close();
    }
  }
);
