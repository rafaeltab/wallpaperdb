import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  admissionTelemetryLayer,
  quotaUsageTelemetryLayer,
} from '../../../src/adapters/admission-telemetry/index.js';
import {
  Admission,
  type AdmissionEvent,
  admissionLayer as makeAdmissionLayer,
  Quota,
  QuotaUnavailable,
  QuotaUsage,
  type QuotaUsageSnapshot,
} from '../../../src/capabilities/admission/index.js';
import {
  memoryQuotaLayer,
  quietAdmissionTelemetry,
  recordingAdmissionTelemetry,
} from '../../helpers/quota.js';

export type AdmissionPolicy = Parameters<typeof makeAdmissionLayer>[0];

export const defaultFallbackPolicy = { capacity: 100000, refillMs: 60000, maxVisitors: 10000 };
export const defaultAdmissionPolicy: AdmissionPolicy = {
  fallback: defaultFallbackPolicy,
  enabled: true,
  limit: 2,
  windowMs: 1000,
};

export type SharedQuotaMode = QuotaUnavailable['reason'] | 'saturated' | 'available';

export class ControllableQuota {
  mode: SharedQuotaMode = 'available';
  readonly sharedCosts: number[] = [];

  constructor(initialMode: SharedQuotaMode = 'available') {
    this.mode = initialMode;
  }

  get layer(): Layer.Layer<Quota> {
    return Layer.succeed(Quota, {
      take: (_visitor, limit, _period, cost) => {
        if (this.mode === 'available') {
          return Effect.sync(() => {
            this.sharedCosts.push(cost);
            return { _tag: 'Allowed' as const, remaining: limit - cost, reset: 1000 };
          });
        }
        if (this.mode === 'saturated') {
          return Effect.succeed({ _tag: 'Saturated' as const });
        }
        return Effect.fail(new QuotaUnavailable({ reason: this.mode }));
      },
    });
  }
}

export const unavailableQuotaLayer: Layer.Layer<Quota> = Layer.succeed(Quota, {
  take: () => Effect.fail(new QuotaUnavailable({ reason: 'unavailable' })),
});

export function createAdmissionLayer(
  policy: AdmissionPolicy = defaultAdmissionPolicy,
  options: { quota?: Layer.Layer<Quota>; recordTelemetry?: boolean } = {}
) {
  const telemetry = options.recordTelemetry ? recordingAdmissionTelemetry() : undefined;
  const quota = options.quota ?? memoryQuotaLayer;
  const layer = makeAdmissionLayer(policy).pipe(
    Layer.provide(Layer.merge(quota, telemetry ? telemetry.layer : quietAdmissionTelemetry))
  );
  return {
    layer,
    events: (telemetry?.events ?? []) as readonly AdmissionEvent[],
  };
}

export interface ObservedMetricPoint {
  readonly name: string;
  readonly value: unknown;
  readonly attributes: Record<string, unknown>;
}

export class MetricObserverProtocol {
  private readonly reader: PeriodicExportingMetricReader;
  private readonly provider: MeterProvider;

  constructor() {
    this.reader = new PeriodicExportingMetricReader({
      exporter: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
      exportIntervalMillis: 60000,
    });
    this.provider = new MeterProvider({ readers: [this.reader] });
    metrics.setGlobalMeterProvider(this.provider);
  }

  async readPoints(): Promise<ObservedMetricPoint[]> {
    const { resourceMetrics } = await this.reader.collect();
    return resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics.flatMap((metric) =>
        metric.dataPoints.map((point) => ({
          name: metric.descriptor.name,
          value: point.value,
          attributes: point.attributes,
        }))
      )
    );
  }

  async close(): Promise<void> {
    metrics.disable();
    await this.provider.shutdown();
  }
}

export async function startAdmissionWithTelemetry(options: {
  policy: AdmissionPolicy;
  isUnavailable: () => boolean;
}) {
  const shared = await Effect.runPromise(Quota.pipe(Effect.provide(memoryQuotaLayer)));
  const runtime = ManagedRuntime.make(
    makeAdmissionLayer(options.policy).pipe(
      Layer.provide(
        Layer.merge(
          admissionTelemetryLayer,
          Layer.succeed(Quota, {
            take: (...args) =>
              options.isUnavailable()
                ? Effect.fail(new QuotaUnavailable({ reason: 'unavailable' }))
                : shared.take(...args),
          })
        )
      )
    )
  );
  const admission = await runtime.runPromise(Admission);
  return {
    admit(visitor: string, cost: number) {
      return Effect.runPromise(admission.admit(visitor, { _tag: 'Valid', cost }));
    },
    rejectInspection(visitor: string) {
      return Effect.runPromise(admission.admit(visitor, { _tag: 'Rejected' }));
    },
    dispose: () => runtime.dispose(),
  };
}

export async function startQuotaUsageTelemetry(options: {
  readSnapshot: () => QuotaUsageSnapshot;
  extraLayer?: Layer.Layer<never>;
}) {
  const layer = quotaUsageTelemetryLayer.pipe(
    Layer.provide(
      Layer.succeed(QuotaUsage, {
        read: () => Effect.sync(options.readSnapshot),
      })
    )
  );
  const runtime = ManagedRuntime.make(
    options.extraLayer ? layer.pipe(Layer.provide(options.extraLayer)) : layer
  );
  await runtime.runPromise(Effect.void);
  return { dispose: () => runtime.dispose() };
}
