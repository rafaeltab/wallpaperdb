import { createServer, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { context, metrics, propagation, trace } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import { recordCounter, telemetryBatchOptions } from '@wallpaperdb/telemetry';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeOtel } from '../src/otel-init.js';
import { functionalDetailTests, serviceCompositionTests } from './helpers/tags.js';

afterEach(() => {
  logs.disable();
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();
});

describe('Telemetry configuration', functionalDetailTests, () => {
  it('allows startup when disabled or when configuration cannot initialize telemetry', async () => {
    expect(
      await Effect.runPromise(initializeOtel({ otelServiceName: 'user' }).pipe(Effect.scoped))
    ).toEqual({ _tag: 'Disabled' });
    expect(
      await Effect.runPromise(
        initializeOtel({
          otelServiceName: 'user',
          otelEndpoint: 'invalid URL',
        }).pipe(Effect.scoped)
      )
    ).toEqual({ _tag: 'Unavailable' });
  });
});

// classification/uncertain: service-composition/integration — exercises the telemetry SDK against a local collector socket; is driven-adapter/integration (telemetry adapter) the better fit?
describe('Telemetry SDK ownership', serviceCompositionTests, () => {
  it('closes stalled collector sockets when later application startup fails', async () => {
    const sockets = new Set<Socket>();
    const collector = createServer((request, response) => {
      request.resume();
      response.writeHead(200);
      response.write(' ');
      const interval = setInterval(() => response.write(' '), 50);
      response.once('close', () => clearInterval(interval));
    });
    collector.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => {
      collector.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = collector.address();
      if (!address || typeof address === 'string') throw new Error('Missing collector TCP address');
      const started = performance.now();
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const status = yield* initializeOtel({
            otelServiceName: 'user-stalled',
            otelEndpoint: `http://127.0.0.1:${address.port}`,
          });
          expect(status).toEqual({ _tag: 'Started' });
          trace.getTracer('contract').startSpan('shutdown.contract').end();
          recordCounter('shutdown.contract', 1);
          logs.getLogger('contract').emit({ body: 'Shutdown contract' });
          return yield* Effect.fail('application startup failed');
        }).pipe(Effect.scoped)
      );
      expect(exit._tag).toBe('Failure');
      expect(performance.now() - started).toBeLessThan(6000);
      await vi.waitFor(() => expect(sockets.size).toBe(0), { timeout: 1000 });
    } finally {
      for (const socket of sockets) socket.destroy();
      collector.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        collector.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('delivers every signal when shutdown starts during scheduled exports', async () => {
    const received = new Map<string, string>();
    const held = new Map<string, ServerResponse>();
    let heldAtShutdown: string[] = [];
    const collector = createServer((request, response) => {
      const path = request.url ?? '';
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const scheduled = !received.has(path) && path !== '/v1/metrics';
        received.set(path, (received.get(path) ?? '') + Buffer.concat(chunks).toString());
        if (!scheduled) {
          response.end('{}');
          return;
        }
        held.set(path, response);
        response.once('close', () => held.delete(path));
      });
    });
    await new Promise<void>((resolve) => {
      collector.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = collector.address();
      if (!address || typeof address === 'string') throw new Error('Missing collector TCP address');
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* initializeOtel({
            otelServiceName: 'user-shutdown-overlap',
            otelEndpoint: `http://127.0.0.1:${address.port}`,
          });
          // Runs just before telemetry shutdown. Shutdown starts in the same turn, so the
          // scheduled exports are still unanswered when it does.
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              heldAtShutdown = [...held.keys()].sort();
              setImmediate(() => {
                for (const response of held.values()) response.end('{}');
              });
            })
          );
          const tracer = trace.getTracer('contract');
          const logger = logs.getLogger('contract');
          // Full batches export at once instead of after the scheduled delay.
          for (let index = 0; index < telemetryBatchOptions.maxExportBatchSize; index++) {
            tracer.startSpan('scheduled.span').end();
            logger.emit({ body: 'Scheduled log' });
          }
          yield* Effect.promise(() =>
            vi.waitFor(() => expect(received.size).toBe(2), { timeout: 30_000, interval: 10 })
          );
          tracer.startSpan('final.span').end();
          logger.emit({ body: 'Final log' });
          recordCounter('final.metric', 1);
        }).pipe(Effect.scoped)
      );
      expect(heldAtShutdown).toEqual(['/v1/logs', '/v1/traces']);
      expect(received.get('/v1/traces')).toContain('final.span');
      expect(received.get('/v1/logs')).toContain('Final log');
      expect(received.get('/v1/metrics')).toContain('final.metric');
    } finally {
      collector.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        collector.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});
