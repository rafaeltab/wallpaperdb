import { Effect, Schema } from 'effect';
import {
  type ControlledProbeOptions,
  createHttpAvailabilityProtocol,
  createInProcessAvailability,
  type HttpAvailabilityProtocol,
} from '../protocols/availability-protocol.js';
import type {
  AvailabilityDriver,
  AvailabilityHealthSnapshot,
  AvailabilityReadySnapshot,
} from './types.js';

const HealthStatusSchema = Schema.Literals(['healthy', 'degraded', 'unhealthy', 'shutting_down']);

const HttpHealthBodySchema = Schema.Struct({
  status: Schema.optional(Schema.Union([HealthStatusSchema, Schema.Number])),
  healthStatus: Schema.optional(HealthStatusSchema),
  checks: Schema.Record(Schema.String, Schema.Boolean),
  timestamp: Schema.String,
  totalDurationMs: Schema.optional(Schema.Number),
});

const HttpReadyBodySchema = Schema.Struct({
  ready: Schema.Boolean,
  reason: Schema.optional(Schema.String),
  timestamp: Schema.String,
});

class InProcessAvailabilityDriver implements AvailabilityDriver {
  readonly kind = 'in-process' as const;
  private initialized = false;
  private shuttingDown = false;

  constructor(private readonly options: ControlledProbeOptions = {}) {}

  async checkHealth(): Promise<AvailabilityHealthSnapshot> {
    const result = await Effect.runPromise(
      createInProcessAvailability(this.options).pipe(
        Effect.flatMap((availability) => availability.health(this.shuttingDown))
      )
    );
    return {
      status: result.status,
      checks: { ...result.checks },
      timestamp: result.timestamp,
      ...('totalDurationMs' in result ? { totalDurationMs: result.totalDurationMs } : {}),
    };
  }

  async checkReady(): Promise<AvailabilityReadySnapshot> {
    return Effect.runPromise(
      createInProcessAvailability(this.options).pipe(
        Effect.flatMap((availability) => availability.ready(this.shuttingDown, this.initialized))
      )
    );
  }

  markInitialized(): void {
    this.initialized = true;
  }

  beginShutdown(): void {
    this.shuttingDown = true;
  }

  async close(): Promise<void> {}
}

class HttpAvailabilityDriver implements AvailabilityDriver {
  readonly kind = 'http' as const;

  constructor(readonly protocol: HttpAvailabilityProtocol) {}

  async checkHealth(): Promise<AvailabilityHealthSnapshot> {
    const response = await this.protocol.get('/health');
    const body = Schema.decodeUnknownSync(HttpHealthBodySchema)(response.body);
    const status =
      body.healthStatus ?? (typeof body.status === 'string' ? body.status : 'unhealthy');
    return {
      status,
      checks: body.checks,
      timestamp: body.timestamp,
      ...(body.totalDurationMs !== undefined ? { totalDurationMs: body.totalDurationMs } : {}),
    };
  }

  async checkReady(): Promise<AvailabilityReadySnapshot> {
    const response = await this.protocol.get('/ready');
    const body = Schema.decodeUnknownSync(HttpReadyBodySchema)(response.body);
    return {
      ready: body.ready,
      timestamp: body.timestamp,
      ...(body.reason !== undefined ? { reason: body.reason } : {}),
    };
  }

  markInitialized(): void {
    this.protocol.markInitialized(true);
  }

  beginShutdown(): void {
    this.protocol.beginShutdown(true);
  }

  close(): Promise<void> {
    return this.protocol.close();
  }
}

export function createInProcessAvailabilityDriver(
  options: ControlledProbeOptions = {}
): AvailabilityDriver {
  return new InProcessAvailabilityDriver(options);
}

export async function createHttpAvailabilityDriver(
  options: ControlledProbeOptions = {}
): Promise<AvailabilityDriver> {
  const availability = await Effect.runPromise(createInProcessAvailability(options));
  return new HttpAvailabilityDriver(await createHttpAvailabilityProtocol({ availability }));
}
