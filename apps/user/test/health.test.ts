import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  Availability,
  AvailabilityProbe,
  availabilityLayer,
} from '../src/capabilities/availability/index.js';
import { capabilityTests } from './helpers/tags.js';

describe('User availability', capabilityTests, () => {
  it('reports partial dependency failure and does not probe during shutdown', async () => {
    let probes = 0;
    const runtime = ManagedRuntime.make(
      availabilityLayer.pipe(
        Layer.provide(
          Layer.succeed(AvailabilityProbe, {
            inspect: () =>
              Effect.sync(() => {
                probes++;
                return { database: true, nats: false, otel: true, workers: true };
              }),
          })
        )
      )
    );
    try {
      expect(
        await runtime.runPromise(Availability.use((service) => service.health(false)))
      ).toMatchObject({
        status: 'degraded',
        checks: { database: true, nats: false, otel: true, workers: true },
      });
      expect(
        await runtime.runPromise(Availability.use((service) => service.health(true)))
      ).toMatchObject({
        status: 'shutting_down',
        checks: {},
      });
      expect(probes).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('reports readiness from initialization and shutdown without probing dependencies', async () => {
    const runtime = ManagedRuntime.make(
      availabilityLayer.pipe(
        Layer.provide(
          Layer.succeed(AvailabilityProbe, {
            inspect: () => Effect.die('Readiness must not probe dependencies'),
          })
        )
      )
    );
    try {
      const read = (shuttingDown: boolean, initialized: boolean) =>
        runtime.runPromise(Availability.use((service) => service.ready(shuttingDown, initialized)));
      expect(await read(false, false)).toMatchObject({
        ready: false,
        reason: 'Service is not yet initialized',
      });
      const initialized = await read(false, true);
      expect(initialized).toEqual({
        ready: true,
        timestamp: new Date(initialized.timestamp).toISOString(),
      });
      expect(await read(true, true)).toMatchObject({
        ready: false,
        reason: 'Service is shutting down',
      });
    } finally {
      await runtime.dispose();
    }
  });
});
