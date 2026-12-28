import { metrics, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { describe, expect, it, vi } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import { functionalDetailTests, serviceCompositionTests } from '../tags.js';

describe('Gateway telemetry configuration', functionalDetailTests, () => {
  it('keeps telemetry disabled when no collector is configured', async () => {
    await gatewayDsl.otel.withTelemetry({ otelServiceName: 'gateway' }, (status) => {
      expect(status).toEqual({ _tag: 'Disabled' });
    });
  });

  it('reports invalid exporter configuration as unavailable', async () => {
    await gatewayDsl.otel.withTelemetry(
      { otelServiceName: 'gateway', otelEndpoint: 'not a URL' },
      (status) => {
        expect(status).toEqual({ _tag: 'Unavailable' });
      }
    );
  });
});

describe('Gateway telemetry bootstrap', serviceCompositionTests, () => {
  it('owns log export through the configured collector instead of an implicit SDK transport', async () => {
    const collector = await gatewayDsl.otel.startCollector();
    vi.stubEnv('OTEL_LOGS_EXPORTER', 'otlp');
    vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'grpc');
    vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'not a URL');
    try {
      await gatewayDsl.otel.withTelemetry(
        { otelServiceName: 'gateway-contract', otelEndpoint: collector.endpoint },
        (status) => {
          expect(status).toEqual({ _tag: 'Started' });
          logs.getLogger('gateway-contract').emit({ body: 'collector ownership contract' });
        }
      );

      expect(collector.requests).toContain('/v1/logs');
      expect(collector.rawPayloadText).toContain('service.instance.id');
    } finally {
      vi.unstubAllEnvs();
      gatewayDsl.otel.resetGlobals();
      await collector.close();
    }
  });

  it.each(['success', 'startup-failure', 'streaming-response'] as const)(
    'releases stalled collector transports before finishing scope cleanup: %s',
    async (outcome) => {
      const collector = await gatewayDsl.otel.startCollector({
        mode: outcome === 'streaming-response' ? 'streaming' : 'stall',
      });
      try {
        const startedAt = performance.now();
        const [finished] = await Promise.allSettled([
          gatewayDsl.otel.withTelemetry(
            { otelServiceName: 'gateway-contract', otelEndpoint: collector.endpoint },
            (status) => {
              expect(status).toEqual({ _tag: 'Started' });
              trace.getTracer('gateway-contract').startSpan('shutdown.contract').end();
              metrics.getMeter('gateway-contract').createCounter('shutdown.contract').add(1);
              logs.getLogger('gateway-contract').emit({ body: 'shutdown contract' });
              if (outcome === 'startup-failure') throw new Error('controlled startup failure');
            }
          ),
        ]);

        expect(performance.now() - startedAt).toBeLessThan(6000);
        expect(finished.status).toBe(outcome === 'startup-failure' ? 'rejected' : 'fulfilled');
        expect(new Set(collector.requests)).toEqual(
          new Set(['/v1/traces', '/v1/metrics', '/v1/logs'])
        );
        // Allow the peer's close notification to arrive after local socket teardown.
        await collector.openSockets.waitFor(0, 500);
      } finally {
        gatewayDsl.otel.resetGlobals();
        await collector.close();
      }
    }
  );

  it.each(['success', 'import-failure', 'cleanup-failure', 'collector-unavailable'] as const)(
    'finishes telemetry cleanup when the bootstrap scope exits: %s',
    async (outcome) => {
      const collector = await gatewayDsl.otel.startCollector({
        mode: outcome === 'collector-unavailable' ? 'unavailable' : 'ok',
      });
      try {
        const [finished] = await Promise.allSettled([
          gatewayDsl.otel.withTelemetry(
            { otelServiceName: 'gateway-contract', otelEndpoint: `${collector.endpoint}/` },
            async (status) => {
              expect(status).toEqual({ _tag: 'Started' });
              trace.getTracer('gateway-contract').startSpan('gateway.bootstrap.contract').end();
              if (outcome === 'import-failure') {
                const missingAdapter = new URL('../missing-adapter.mjs', import.meta.url).href;
                await import(missingAdapter);
              }
            },
            outcome === 'cleanup-failure'
              ? { cleanupFailure: new Error('controlled cleanup failure') }
              : {}
          ),
        ]);

        expect(finished.status).toBe(
          outcome === 'success' || outcome === 'collector-unavailable' ? 'fulfilled' : 'rejected'
        );
        expect(collector.requests).toContain('/v1/traces');
      } finally {
        gatewayDsl.otel.resetGlobals();
        await collector.close();
      }
    }
  );
});
