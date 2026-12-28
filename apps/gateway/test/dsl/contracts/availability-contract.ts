import { it } from 'vitest';
import { AvailabilityDriverDsl } from '../capability-dsls.js';
import type { AvailabilityDriver } from '../drivers/types.js';
import type { ControlledProbeOptions } from '../protocols/availability-protocol.js';

export function availabilityContract(
  acquire: (options?: ControlledProbeOptions) => Promise<AvailabilityDriver>
) {
  const withAvailability = async (
    options: ControlledProbeOptions | undefined,
    run: (availability: AvailabilityDriverDsl) => Promise<void>
  ) => {
    const availability = new AvailabilityDriverDsl(await acquire(options));
    try {
      await run(availability);
    } finally {
      await availability.close();
    }
  };

  it('reports healthy dependencies before initialization', async () => {
    await withAvailability(undefined, async (availability) => {
      await availability.expectHealthy({ opensearch: true, nats: true, otel: true });
    });
  });

  it('reports not ready until initialization completes', async () => {
    await withAvailability(undefined, async (availability) => {
      await availability.expectNotReady('Service is not yet initialized');
    });
  });

  it('reports ready once initialized with a complete catalogue', async () => {
    await withAvailability(undefined, async (availability) => {
      availability.markInitialized();
      await availability.expectReady();
    });
  });

  it('reports shutting_down health and unready state once shutdown begins', async () => {
    await withAvailability(undefined, async (availability) => {
      availability.markInitialized();
      availability.beginShutdown();
      await availability.expectShuttingDown();
      await availability.expectNotReady('Service is shutting down');
    });
  });

  it.each([
    ['degraded', { opensearch: false, nats: true, otel: false }],
    ['unhealthy', { opensearch: false, nats: false, otel: false }],
  ] as const)('reports %s health when dependencies fail', async (status, dependencies) => {
    await withAvailability({ dependencies }, async (availability) => {
      await availability.expectHealthStatus(status, dependencies);
    });
  });

  it.each([
    ['backfilling', 'The catalogue backfill has not completed'],
    ['catching-up', 'The catalogue is catching up with recent events'],
  ] as const)('reports not ready while catalogue is %s', async (catalogue, reason) => {
    await withAvailability({ catalogue }, async (availability) => {
      availability.markInitialized();
      await availability.expectNotReady(reason);
    });
  });
}
