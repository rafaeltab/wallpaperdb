import { expect, it } from 'vitest';
import type { AvailabilityDriver } from '../drivers/types.js';

/**
 * Shared Availability domain contract executed identically against the in-process
 * Effect capability driver and the HTTP (/health, /ready) driving adapter driver.
 */
export function availabilityContract(acquire: () => Promise<AvailabilityDriver>) {
  it('reports healthy before readiness, ready after initialization, and shutting_down on shutdown', async () => {
    const availability = await acquire();
    try {
      expect(await availability.checkHealth()).toMatchObject({
        status: 'healthy',
        checks: { opensearch: true, nats: true, otel: true },
      });

      expect(await availability.checkReady()).toMatchObject({
        ready: false,
        reason: 'Service is not yet initialized',
      });

      availability.markInitialized();
      expect(await availability.checkReady()).toMatchObject({ ready: true });

      availability.beginShutdown();
      expect(await availability.checkHealth()).toMatchObject({
        status: 'shutting_down',
        checks: {},
      });
      expect(await availability.checkReady()).toMatchObject({
        ready: false,
        reason: 'Service is shutting down',
      });
    } finally {
      await availability.close();
    }
  });
}
