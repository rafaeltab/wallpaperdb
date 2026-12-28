import { Effect, Layer } from 'effect';
import {
  Admission,
  admissionLayer as makeAdmissionLayer,
} from '../../../src/capabilities/admission/index.js';
import {
  Availability,
  AvailabilityProbe,
  availabilityLayer,
} from '../../../src/capabilities/availability/index.js';
import { Backfills } from '../../../src/capabilities/backfill/index.js';
import { Catalogue, type Profile } from '../../../src/capabilities/catalogue/index.js';
import { createHttpApp, type HttpConfig } from '../../../src/http/index.js';
import { memoryQuotaLayer, quietAdmissionTelemetry } from './quota.js';

export interface HttpTestServices {
  readonly catalogue: Catalogue;
  readonly admission: Admission;
  readonly availability: Availability;
  readonly backfills: Backfills;
}

export const httpConfig: HttpConfig = {
  trustedProxies: [],
  nodeEnv: 'test',
  assetServiceUrl: 'http://asset.example.com',
  assetPublicPath: '/asset',
  graphqlMaxActive: 32,
  graphqlDeadlineMs: 5000,
  graphqlMaxDepth: 7,
  graphqlMaxComplexity: 2000,
  graphqlMaxUniqueFields: 50,
  graphqlMaxAliases: 20,
  graphqlMaxBatchSize: 10,
  graphqlIntrospectionEnabled: true,
  quotaCapacity: 1000000,
  projectionVersion: 1,
};

export const noBackfills: Backfills = {
  catalogue: () => Effect.succeed('complete'),
  start: () => Effect.succeed({ _tag: 'UnknownSource' }),
  status: () => Effect.succeed([]),
  advance: () => Effect.void,
};

export class EmptyCatalogue implements Catalogue {
  searchProfiles() {
    return Effect.succeed({
      _tag: 'Found',
      value: {
        profiles: [],
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: null,
          endCursor: null,
        },
      },
    } satisfies Effect.Success<ReturnType<Catalogue['searchProfiles']>>);
  }
  search() {
    return Effect.succeed({
      _tag: 'Found',
      value: {
        wallpapers: [],
        pageInfo: {
          hasNextPage: false,
          hasPreviousPage: false,
          startCursor: null,
          endCursor: null,
        },
      },
    } satisfies Awaited<Effect.Success<ReturnType<Catalogue['search']>>>);
  }
  wallpaper() {
    return Effect.succeed(null);
  }
  profile(): Effect.Effect<Profile | null> {
    return this.wallpaper();
  }
  profileByHandle() {
    return this.wallpaper();
  }
  profiles(ids: string[]) {
    return Effect.succeed(ids.map(() => null));
  }
}

export function httpTestLayer(
  config: HttpConfig = httpConfig,
  ports: Partial<HttpTestServices> = {}
) {
  return Layer.mergeAll(
    Layer.succeed(Catalogue, ports.catalogue ?? new EmptyCatalogue()),
    Layer.succeed(Backfills, ports.backfills ?? noBackfills),
    ports.admission
      ? Layer.succeed(Admission, ports.admission)
      : admissionLayer({
          enabled: true,
          limit: config.quotaCapacity,
          windowMs: 60000,
          fallback: { capacity: 100000, refillMs: 60000, maxVisitors: 10000 },
        }).pipe(Layer.provide(memoryQuotaLayer)),
    ports.availability
      ? Layer.succeed(Availability, ports.availability)
      : availabilityLayer.pipe(
          Layer.provide(
            Layer.succeed(AvailabilityProbe, {
              inspect: () => Effect.succeed({ nats: true, opensearch: true, otel: true }),
              catalogue: () => Effect.succeed('complete'),
            })
          )
        )
  );
}

export function createTestHttpApp(
  config: HttpConfig = httpConfig,
  ports: Partial<HttpTestServices> = {}
) {
  return createHttpApp(config, httpTestLayer(config, ports));
}

function admissionLayer(policy: Parameters<typeof makeAdmissionLayer>[0]) {
  return makeAdmissionLayer(policy).pipe(Layer.provide(quietAdmissionTelemetry));
}
