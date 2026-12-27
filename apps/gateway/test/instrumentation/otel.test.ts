import { metrics, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { initializeOtel } from '../../src/otel-init.js';
import { gatewayDsl } from '../dsl/index.js';
import { functionalDetailTests, serviceCompositionTests } from '../tags.js';

describe('Gateway telemetry configuration', functionalDetailTests, () => {
  it('keeps telemetry disabled when no collector is configured', async () => {
    expect(
      await Effect.runPromise(initializeOtel({ otelServiceName: 'gateway' }).pipe(Effect.scoped))
    ).toEqual({ _tag: 'Disabled' });
  });

  it('reports invalid exporter configuration as unavailable', async () => {
    expect(
      await Effect.runPromise(
        initializeOtel({ otelServiceName: 'gateway', otelEndpoint: 'not a URL' }).pipe(
          Effect.scoped
        )
      )
    ).toEqual({ _tag: 'Unavailable' });
  });
});

describe('Gateway telemetry bootstrap', serviceCompositionTests, () => {
  it('owns log export through the configured collector instead of an implicit SDK transport', async () => {
    const collector = await gatewayDsl.otel.startCollector();
    vi.stubEnv('OTEL_LOGS_EXPORTER', 'otlp');
    vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'grpc');
    vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'not a URL');
    try {
      const status = await Effect.runPromise(
        Effect.gen(function* () {
          const started = yield* initializeOtel({
            otelServiceName: 'gateway-contract',
            otelEndpoint: collector.endpoint,
          });
          logs.getLogger('gateway-contract').emit({ body: 'collector ownership contract' });
          return started;
        }).pipe(Effect.scoped)
      );

      expect(status).toEqual({ _tag: 'Started' });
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
        const finished = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const status = yield* initializeOtel({
                otelServiceName: 'gateway-contract',
                otelEndpoint: collector.endpoint,
              });
              expect(status).toEqual({ _tag: 'Started' });
              trace.getTracer('gateway-contract').startSpan('shutdown.contract').end();
              metrics.getMeter('gateway-contract').createCounter('shutdown.contract').add(1);
              logs.getLogger('gateway-contract').emit({ body: 'shutdown contract' });
              if (outcome === 'startup-failure') {
                return yield* Effect.fail('controlled startup failure');
              }
            })
          )
        );

        expect(performance.now() - startedAt).toBeLessThan(6000);
        expect(finished._tag).toBe(outcome === 'startup-failure' ? 'Failure' : 'Success');
        expect(new Set(collector.requests)).toEqual(
          new Set(['/v1/traces', '/v1/metrics', '/v1/logs'])
        );
        // Allow the peer's close notification to arrive after local socket teardown.
        await vi.waitFor(() => expect(collector.sockets.size).toBe(0), { timeout: 500 });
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
        const finished = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const status = yield* initializeOtel({
                otelServiceName: 'gateway-contract',
                otelEndpoint: `${collector.endpoint}/`,
              });
              expect(status).toEqual({ _tag: 'Started' });
              trace.getTracer('gateway-contract').startSpan('gateway.bootstrap.contract').end();
              if (outcome === 'cleanup-failure') {
                yield* Effect.addFinalizer(() => Effect.die('controlled cleanup failure'));
              }
              if (outcome === 'import-failure') {
                const missingAdapter = new URL('../missing-adapter.mjs', import.meta.url).href;
                yield* Effect.tryPromise(() => import(missingAdapter));
              }
            })
          )
        );

        expect(finished._tag).toBe(
          outcome === 'success' || outcome === 'collector-unavailable' ? 'Success' : 'Failure'
        );
        expect(collector.requests).toContain('/v1/traces');
      } finally {
        gatewayDsl.otel.resetGlobals();
        await collector.close();
      }
    }
  );
});
