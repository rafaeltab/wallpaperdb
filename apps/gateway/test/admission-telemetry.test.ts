import { Effect, Layer, ManagedRuntime, Tracer } from 'effect';
import { expect, it } from 'vitest';
import { quotaUsageTelemetryLayer } from '../src/adapters/admission-telemetry/index.js';
import { QuotaUsage, type QuotaUsageSnapshot } from '../src/capabilities/admission/index.js';
import { gatewayTracingLayer } from '../src/runtime.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterUnitTests, drivingAdapterUnitTests } from './tags.js';

it(
  'exports charged points and denials through the admission telemetry mechanism without identities',
  drivenAdapterUnitTests,
  async () => {
    const metrics = gatewayDsl.admission.observeMetrics();
    let unavailable = false;
    const admission = await gatewayDsl.admission.startWithTelemetry({
      policy: {
        enabled: true,
        limit: 300,
        windowMs: 60000000,
        fallback: { capacity: 100, refillMs: 60000000, maxVisitors: 10 },
      },
      isUnavailable: () => unavailable,
    });
    try {
      await admission.admit('private-identity', 300);
      await admission.admit('private-identity', 100);
      unavailable = true;
      await admission.rejectInspection('private-identity');
      await admission.rejectInspection('private-identity');

      const points = await metrics.readPoints();
      expect(points).toEqual(
        expect.arrayContaining([
          { name: 'admission.cost.charged', value: 300, attributes: { mode: 'shared' } },
          { name: 'admission.cost.charged', value: 100, attributes: { mode: 'local' } },
          { name: 'admission.quota.denied', value: 1, attributes: { mode: 'shared' } },
          { name: 'admission.quota.denied', value: 1, attributes: { mode: 'local' } },
        ])
      );
      expect(JSON.stringify(points)).not.toContain('private-identity');
    } finally {
      await admission.dispose();
      await metrics.close();
    }
  }
);

it(
  'collects current shared usage while idle, hides unavailable values and unregisters on shutdown',
  drivingAdapterUnitTests,
  async () => {
    const metrics = gatewayDsl.admission.observeMetrics();
    let reads = 0;
    let snapshot: QuotaUsageSnapshot = {
      _tag: 'Available',
      minute: 120,
      sampledAt: 135,
      points: 1000,
      activeIps: 2,
    };
    const usage = await gatewayDsl.admission.startUsageTelemetry({
      readSnapshot: () => {
        reads += 1;
        return snapshot;
      },
    });
    try {
      expect(await metrics.readPoints()).toEqual(
        expect.arrayContaining([
          { name: 'admission.usage.points', value: 1000, attributes: {} },
          { name: 'admission.usage.active_ips', value: 2, attributes: {} },
          { name: 'admission.usage.minute', value: 120, attributes: {} },
          { name: 'admission.usage.sampled_at', value: 135, attributes: {} },
          { name: 'admission.usage.available', value: 1, attributes: {} },
        ])
      );

      snapshot = { _tag: 'Unavailable' };
      expect(await metrics.readPoints()).toEqual([
        { name: 'admission.usage.available', value: 0, attributes: {} },
        { name: 'admission.usage.points', value: Number.NaN, attributes: {} },
        { name: 'admission.usage.active_ips', value: Number.NaN, attributes: {} },
        { name: 'admission.usage.minute', value: 0, attributes: {} },
        { name: 'admission.usage.sampled_at', value: 0, attributes: {} },
        { name: 'admission.usage.observed_at', value: expect.any(Number), attributes: {} },
      ]);

      snapshot = { _tag: 'Available', minute: 180, sampledAt: 185, points: 0, activeIps: 0 };
      expect(await metrics.readPoints()).toContainEqual({
        name: 'admission.usage.minute',
        value: 180,
        attributes: {},
      });

      await usage.dispose();
      const before = reads;
      await metrics.readPoints();
      expect(reads).toBe(before);
    } finally {
      await usage.dispose();
      await metrics.close();
    }
  }
);

it(
  'preserves the configured gateway tracer when collection invokes an Effect port',
  drivingAdapterUnitTests,
  async () => {
    const metrics = gatewayDsl.admission.observeMetrics();
    let configuredTracer: Tracer.Tracer | undefined;
    let collectedTracer: Tracer.Tracer | undefined;
    const usage = Layer.effect(
      QuotaUsage,
      Effect.gen(function* () {
        configuredTracer = yield* Tracer.Tracer;
        return QuotaUsage.of({
          read: () =>
            Effect.gen(function* () {
              collectedTracer = yield* Tracer.Tracer;
              return { _tag: 'Unavailable' };
            }),
        });
      })
    );
    const runtime = ManagedRuntime.make(
      quotaUsageTelemetryLayer.pipe(Layer.provide(usage), Layer.provide(gatewayTracingLayer))
    );
    try {
      await runtime.runPromise(Effect.void);
      await metrics.readPoints();
      expect(configuredTracer).toBeDefined();
      expect(collectedTracer).toBe(configuredTracer);
    } finally {
      await runtime.dispose();
      await metrics.close();
    }
  }
);
