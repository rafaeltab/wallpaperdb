import { Effect } from 'effect';
import { expect } from 'vitest';
import { AvailabilityProbe } from '../../src/capabilities/availability/index.js';
import {
  type CatalogueReadinessState,
  type ControlledProbeOptions,
  createDependencyProbeLayer,
  createHttpAvailabilityProtocol,
  createInProcessAvailability,
  type HttpAvailabilityProtocol,
  type HttpAvailabilityResponse,
} from './protocols/availability-protocol.js';
import type { HttpTestServices } from './protocols/http-fixture.js';

class HttpAvailabilityDsl {
  constructor(readonly driver: HttpAvailabilityProtocol) {}

  health() {
    return this.driver.get('/health');
  }

  ready() {
    return this.driver.get('/ready');
  }

  openApiDocument() {
    return this.driver.get('/documentation/json');
  }

  getPath(url: string) {
    return this.driver.get(url);
  }

  markInitialized() {
    this.driver.markInitialized(true);
  }

  beginShutdown() {
    this.driver.beginShutdown(true);
  }

  expectProblemDetails(
    response: HttpAvailabilityResponse,
    status: number,
    fields: Record<string, unknown>
  ) {
    expect(response.status).toBe(status);
    expect(response.contentType).toContain('application/problem+json');
    expect(response.body).toMatchObject({ status, ...fields });
  }

  close() {
    return this.driver.close();
  }
}

export const availabilityDsl = {
  inProcess(options: ControlledProbeOptions = {}) {
    return createInProcessAvailability(options);
  },

  inspectDependencies(
    checks: Parameters<typeof createDependencyProbeLayer>[0],
    catalogue?: () => Effect.Effect<CatalogueReadinessState>
  ) {
    return AvailabilityProbe.use((probe) => probe.inspect()).pipe(
      Effect.provide(createDependencyProbeLayer(checks, catalogue))
    );
  },

  dependencyProbeLayer: createDependencyProbeLayer,

  async overHttp(ports: Partial<HttpTestServices> = {}) {
    return new HttpAvailabilityDsl(await createHttpAvailabilityProtocol(ports));
  },
};
