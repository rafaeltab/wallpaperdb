import { expect, it } from 'vitest';
import type { AvailabilityDriver } from '../drivers/types.js';
import type { ControlledProbeOptions } from '../protocols/availability-protocol.js';

export function availabilityContract(
  acquire: (options?: ControlledProbeOptions) => Promise<AvailabilityDriver>
) {
  const withAvailability = async (
    options: ControlledProbeOptions | undefined,
    run: (availability: AvailabilityDriver) => Promise<void>
  ) => {
    const availability = await acquire(options);
    try {
      await run(availability);
    } finally {
      await availability.close();
    }
  };

  it('reports healthy dependencies before initialization', async () => {
    await withAvailability(undefined, async (availability) => {
      expect(await availability.checkHealth()).toMatchObject({
        status: 'healthy',
        checks: { opensearch: true, nats: true, otel: true },
      });
    });
  });

  it('reports not ready until initialization completes', async () => {
    await withAvailability(undefined, async (availability) => {
      expect(await availability.checkReady()).toMatchObject({
        ready: false,
        reason: 'Service is not yet initialized',
      });
    });
  });

  it('reports ready once initialized with a complete catalogue', async () => {
    await withAvailability(undefined, async (availability) => {
      availability.markInitialized();
      expect(await availability.checkReady()).toMatchObject({ ready: true });
    });
  });

  it('reports shutting_down health and unready state once shutdown begins', async () => {
    await withAvailability(undefined, async (availability) => {
      availability.markInitialized();
      availability.beginShutdown();
      expect(await availability.checkHealth()).toMatchObject({
        status: 'shutting_down',
        checks: {},
      });
      expect(await availability.checkReady()).toMatchObject({
        ready: false,
        reason: 'Service is shutting down',
      });
    });
  });

  it.each([
    ['degraded', { opensearch: false, nats: true, otel: false }],
    ['unhealthy', { opensearch: false, nats: false, otel: false }],
  ] as const)('reports %s health when dependencies fail', async (status, dependencies) => {
    await withAvailability({ dependencies }, async (availability) => {
      expect(await availability.checkHealth()).toMatchObject({ status, checks: dependencies });
    });
  });

  it.each([
    ['backfilling', 'The catalogue backfill has not completed'],
    ['catching-up', 'The catalogue is catching up with recent events'],
  ] as const)('reports not ready while catalogue is %s', async (catalogue, reason) => {
    await withAvailability({ catalogue }, async (availability) => {
      availability.markInitialized();
      expect(await availability.checkReady()).toMatchObject({ ready: false, reason });
    });
  });
}
