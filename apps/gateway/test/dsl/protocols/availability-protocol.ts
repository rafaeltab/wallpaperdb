import { type Duration, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { availabilityProbeLayer } from '../../../src/adapters/availability/index.js';
import {
  Availability,
  AvailabilityProbe,
  availabilityLayer,
} from '../../../src/capabilities/availability/index.js';
import {
  createTestHttpApp,
  EmptyCatalogue,
  httpConfig,
  type HttpTestServices,
} from '../../helpers/http-fixture.js';

export type CatalogueReadinessState = 'complete' | 'backfilling' | 'catching-up';

export interface ControlledProbeOptions {
  readonly inspect?: () => Effect.Effect<{ opensearch: boolean; nats: boolean; otel: boolean }>;
  readonly dependencies?: { opensearch: boolean; nats: boolean; otel: boolean };
  readonly catalogue?: CatalogueReadinessState;
  readonly delay?: Duration.Input;
}

export function createInProcessAvailability(options: ControlledProbeOptions = {}) {
  const dependencies = options.dependencies ?? { opensearch: true, nats: true, otel: true };
  const catalogue = options.catalogue ?? 'complete';
  const probe: AvailabilityProbe = {
    catalogue: () => Effect.succeed(catalogue),
    inspect:
      options.inspect ??
      (() =>
        options.delay
          ? Effect.sleep(options.delay).pipe(Effect.as(dependencies))
          : Effect.succeed(dependencies)),
  };
  return Effect.service(Availability).pipe(
    Effect.provide(availabilityLayer.pipe(Layer.provide(Layer.succeed(AvailabilityProbe, probe))))
  );
}

export function createDependencyProbeLayer(
  checks: Parameters<typeof availabilityProbeLayer>[0],
  catalogue: () => Effect.Effect<CatalogueReadinessState> = () => Effect.succeed('complete')
) {
  return availabilityProbeLayer(checks, catalogue);
}

export interface HttpAvailabilityResponse {
  readonly status: number;
  readonly contentType: string | undefined;
  // biome-ignore lint/suspicious/noExplicitAny: HTTP JSON payloads vary across health, readiness, problem details, and OpenAPI docs
  readonly body: any;
}

export class HttpAvailabilityProtocol {
  constructor(readonly app: FastifyInstance) {}

  async get(url: string): Promise<HttpAvailabilityResponse> {
    const response = await this.app.inject({ url });
    const contentType = response.headers['content-type'];
    return {
      status: response.statusCode,
      contentType: typeof contentType === 'string' ? contentType : undefined,
      body: response.json(),
    };
  }

  markInitialized(initialized = true) {
    this.app.connectionsState.connectionsInitialized = initialized;
  }

  beginShutdown(shuttingDown = true) {
    this.app.connectionsState.isShuttingDown = shuttingDown;
  }

  close() {
    return this.app.close();
  }
}

export async function createHttpAvailabilityProtocol(
  ports: Partial<HttpTestServices> = {}
): Promise<HttpAvailabilityProtocol> {
  const app = await createTestHttpApp(httpConfig, {
    catalogue: new EmptyCatalogue(),
    admission: {
      admit: () => Effect.succeed({ _tag: 'Allowed', remaining: 100, reset: 1000 }),
    },
    ...ports,
  });
  return new HttpAvailabilityProtocol(app);
}
