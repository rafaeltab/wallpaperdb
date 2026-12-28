import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { Redis } from 'ioredis';
import { GenericContainer, type StartedTestContainer } from 'testcontainers';
import { expect } from 'vitest';
import { admissionTelemetryLayer } from '../../../src/adapters/admission-telemetry/index.js';
import { redisQuotaLayer } from '../../../src/adapters/redis/index.js';
import {
  Admission,
  admissionLayer,
  Quota,
  type QuotaUnavailable,
  QuotaUsage,
} from '../../../src/capabilities/admission/index.js';
import type { AdmissionPolicy } from './admission-protocol.js';
import { Tally } from './change-signal.js';
import type { CallOptions } from './search-client.js';

export class RedisQuotaClusterProtocol {
  private container: StartedTestContainer | undefined;
  private mappedPort: number | undefined;

  get port(): number {
    if (this.mappedPort === undefined) throw new Error('Start Redis container before reading port');
    return this.mappedPort;
  }

  async start(): Promise<void> {
    this.container = await new GenericContainer('redis:7-alpine').withExposedPorts(6379).start();
    this.mappedPort = this.container.getMappedPort(6379);
  }

  async stop(): Promise<void> {
    await this.container?.stop();
  }

  controlClient(): Redis {
    return new Redis({ host: '127.0.0.1', port: this.port });
  }

  async startReplica(port = this.port, enabled = true) {
    const runtime = ManagedRuntime.make(
      redisQuotaLayer({ redisEnabled: enabled, redisHost: '127.0.0.1', redisPort: port })
    );
    const quota = await runtime.runPromise(Quota);
    const usage = await runtime.runPromise(QuotaUsage);
    const take = (
      visitor: string,
      limit: number,
      windowMs: number,
      cost: number,
      options?: CallOptions
    ) =>
      Effect.runPromise(
        quota
          .take(visitor, limit, windowMs, cost)
          .pipe(Effect.catchTag('QuotaUnavailable', Effect.succeed)),
        options
      );
    const readUsage = () => Effect.runPromise(usage.read());
    return {
      take,
      async expectAllowed(
        visitor: string,
        limit: number,
        windowMs: number,
        cost: number,
        expected?: { readonly remaining?: number }
      ) {
        const result = await take(visitor, limit, windowMs, cost);
        expect(result).toMatchObject({ _tag: 'Allowed', ...expected });
        return result;
      },
      async expectRateLimited(visitor: string, limit: number, windowMs: number, cost: number) {
        const result = await take(visitor, limit, windowMs, cost);
        expect(result).toMatchObject({ _tag: 'Limited' });
        if (result._tag !== 'Limited') throw new Error('Expected quota denial');
        return result;
      },
      async expectSaturated(visitor: string, limit: number, windowMs: number, cost: number) {
        expect(await take(visitor, limit, windowMs, cost)).toMatchObject({ _tag: 'Saturated' });
      },
      async expectUnavailable(
        visitor: string,
        limit: number,
        windowMs: number,
        cost: number,
        reason?: QuotaUnavailable['reason']
      ) {
        expect(await take(visitor, limit, windowMs, cost)).toMatchObject({
          _tag: 'QuotaUnavailable',
          ...(reason !== undefined ? { reason } : {}),
        });
      },
      async expectEventuallyAllowed(
        visitor: string,
        limit: number,
        windowMs: number,
        cost: number,
        expected?: { readonly remaining?: number },
        options?: { readonly timeout?: number }
      ) {
        await expect
          .poll(() => take(visitor, limit, windowMs, cost), options)
          .toMatchObject({ _tag: 'Allowed', ...expected });
      },
      async expectEventuallyRateLimited(
        visitor: string,
        limit: number,
        windowMs: number,
        cost: number,
        options?: { readonly timeout?: number }
      ) {
        await expect
          .poll(() => take(visitor, limit, windowMs, cost), options)
          .toMatchObject({ _tag: 'Limited' });
      },
      async expectEventuallyUnavailable(
        visitor: string,
        limit: number,
        windowMs: number,
        cost: number,
        options?: { readonly timeout?: number }
      ) {
        await expect
          .poll(() => take(visitor, limit, windowMs, cost), options)
          .toMatchObject({ _tag: 'QuotaUnavailable' });
      },
      async expectUsageAvailable(expected?: {
        readonly points?: number;
        readonly activeIps?: number;
      }) {
        expect(await readUsage()).toMatchObject({ _tag: 'Available', ...expected });
      },
      async expectUsageUnavailable() {
        expect(await readUsage()).toEqual({ _tag: 'Unavailable' });
      },
      async expectUsageEventuallyAvailable(options?: { readonly timeout?: number }) {
        await expect.poll(readUsage, options).toMatchObject({ _tag: 'Available' });
      },
      async expectUsageEventuallyUnavailable(options?: { readonly timeout?: number }) {
        await expect.poll(readUsage, options).toEqual({ _tag: 'Unavailable' });
      },
      dispose: () => runtime.dispose(),
    };
  }

  /** Admission of one Gateway replica, which falls back to its own budget without Redis. */
  async startAdmission(policy: AdmissionPolicy, port = this.port) {
    const runtime = ManagedRuntime.make(
      admissionLayer(policy).pipe(
        Layer.provide(admissionTelemetryLayer),
        Layer.provide(
          redisQuotaLayer({ redisEnabled: true, redisHost: '127.0.0.1', redisPort: port })
        )
      )
    );
    const admission = await runtime.runPromise(Admission);
    return {
      admission,
      admit: (visitor: string, cost: number) =>
        Effect.runPromise(admission.admit(visitor, { _tag: 'Valid', cost })),
      dispose: () => runtime.dispose(),
    };
  }

  async startProxy() {
    let forwardsReplies = true;
    let holdsReplies = false;
    const heldReplies: Array<{ socket: Socket; chunk: Buffer }> = [];
    let acceptsConnections = true;
    let evals = 0;
    let connections = 0;
    const sockets = new Set<Socket>();
    const openSockets = new Tally('open sockets');
    const server = createServer((socket) => {
      if (!acceptsConnections) {
        socket.destroy();
        return;
      }
      sockets.add(socket);
      openSockets.add();
      connections += 1;
      const upstream = connect(this.port, '127.0.0.1');
      socket.on('data', (chunk) => {
        evals += chunk.toString().split('\r\neval\r\n').length - 1;
        upstream.write(chunk);
      });
      upstream.on('data', (chunk) => {
        if (holdsReplies) heldReplies.push({ socket, chunk });
        else if (forwardsReplies) socket.write(chunk);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        openSockets.add(-1);
        upstream.destroy();
      });
      upstream.on('close', () => socket.destroy());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    return {
      port: address.port,
      openSockets,
      get evals() {
        return evals;
      },
      get connections() {
        return connections;
      },
      stall() {
        forwardsReplies = false;
      },
      holdReplies() {
        holdsReplies = true;
      },
      releaseReplies() {
        holdsReplies = false;
        for (const { socket, chunk } of heldReplies.splice(0)) socket.write(chunk);
      },
      disconnect() {
        acceptsConnections = false;
        for (const socket of sockets) socket.destroy();
      },
      restore() {
        forwardsReplies = true;
        acceptsConnections = true;
      },
      async close() {
        for (const socket of sockets) socket.destroy();
        server.close();
        await once(server, 'close');
      },
    };
  }

  observeQuotaMetrics() {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    return {
      async read() {
        await provider.forceFlush();
        return exporter.getMetrics().flatMap((resource) =>
          resource.scopeMetrics.flatMap((scope) =>
            scope.metrics
              .filter(
                (metric) =>
                  metric.descriptor.name === 'admission.quota.unavailable' ||
                  metric.descriptor.name === 'admission.quota.saturated'
              )
              .flatMap((metric) =>
                metric.dataPoints.map((point) => ({
                  attributes: point.attributes,
                  value: point.value,
                }))
              )
          )
        );
      },
      async close() {
        metrics.disable();
        await provider.shutdown();
      },
    };
  }
}
