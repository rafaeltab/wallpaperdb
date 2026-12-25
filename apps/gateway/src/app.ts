import {
  admissionTelemetryLayer,
  quotaUsageTelemetryLayer,
} from './adapters/admission-telemetry/index.js';
import { Effect, Layer, Redacted } from 'effect';
import type { FastifyInstance } from 'fastify';
import { availabilityProbeLayer } from './adapters/availability/index.js';
import { NatsProjectionConsumer, natsProjectionLayer } from './adapters/events/index.js';
import { OpenSearchGateway, openSearchLayer } from './adapters/opensearch/index.js';
import { redisQuotaLayer } from './adapters/redis/index.js';
import { tombstoneSweepLayer } from './adapters/tombstone-sweep/index.js';
import { admissionLayer } from './capabilities/admission/index.js';
import { backfillSupervisorLayer } from './adapters/backfill-supervisor/index.js';
import {
  assetColorsCollection,
  httpBackfillSource,
  type OwnerCollection,
  profileCollection,
  assetCapabilitiesCollection,
  wallpaperCollection,
} from './adapters/backfill-sources/index.js';
import { backfillLayer, Backfills, BackfillSources } from './capabilities/backfill/index.js';
import { availabilityLayer } from './capabilities/availability/index.js';
import { catalogueLayer } from './capabilities/catalogue/index.js';
import { tombstoneRetentionLayer } from './capabilities/tombstones/index.js';
import type { Config } from './config.js';
import { signedCursorsLayer } from './cursors/index.js';
import { createHttpApp } from './http/index.js';
import { projectionLayer } from './capabilities/projection/index.js';
import { gatewayTracingLayer } from './runtime.js';

/** The collection of an owning service that fills one of the catalogue's indices. */
export interface CatalogueBackfill extends OwnerCollection {
  readonly index: 'wallpapers' | 'profiles';
}

/** A collection registered here becomes required for every index created from then on. */
function catalogueBackfills(config: Config): readonly CatalogueBackfill[] {
  return [
    { index: 'profiles', ...profileCollection(config.userServiceUrl) },
    { index: 'wallpapers', ...wallpaperCollection(config.wallpaperServiceUrl) },
    { index: 'wallpapers', ...assetColorsCollection(config.colorExtractorServiceUrl) },
    { index: 'wallpapers', ...assetCapabilitiesCollection(config.assetPrivateUrl) },
  ];
}

interface AppOptions {
  readonly backfills?: readonly CatalogueBackfill[];
  readonly signal?: AbortSignal;
  readonly logger?: boolean;
  readonly enableOtel?: boolean;
  readonly otelHealthy?: boolean;
  readonly shutdownTimeoutMs?: number;
}

/** The one production graph selects implementations and owns shared lifetimes. */
function gatewayLayer(config: Config, options: AppOptions = {}) {
  const collections = options.backfills ?? catalogueBackfills(config);
  const filling = (index: CatalogueBackfill['index']) =>
    collections.filter((entry) => entry.index === index).map(({ collection }) => collection);
  const search = openSearchLayer({
    url: config.opensearchUrl,
    username: config.opensearchUsername,
    password:
      config.opensearchPassword === undefined
        ? undefined
        : Redacted.value(config.opensearchPassword),
    wallpaperIndex: config.opensearchIndex,
    profileIndex: config.opensearchProfileIndex,
    assetColorsIndex: config.opensearchAssetColorsIndex,
    assetCapabilitiesIndex: config.opensearchAssetCapabilitiesIndex,
    projectionVersion: config.projectionVersion,
    backfills: { wallpapers: filling('wallpapers'), profiles: filling('profiles') },
  });
  const projection = projectionLayer.pipe(Layer.provide(search));
  const consumers = natsProjectionLayer({
    url: config.natsUrl,
    projectionVersion: config.projectionVersion,
    wallpaperStream: config.natsStream,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  }).pipe(Layer.provide(projection));
  const token = config.backfillServiceToken && Redacted.value(config.backfillServiceToken);
  const backfills = backfillLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        search,
        projection,
        consumers,
        Layer.succeed(
          BackfillSources,
          collections.map((collection) => httpBackfillSource(collection, token))
        )
      )
    )
  );
  const tombstoneSweep = tombstoneSweepLayer.pipe(
    Layer.provide(tombstoneRetentionLayer),
    Layer.provide(search)
  );
  const catalogue = catalogueLayer().pipe(
    Layer.provide(
      Layer.mergeAll(
        search,
        signedCursorsLayer({
          secret: Redacted.value(config.cursorSecret),
          expirationMs: config.cursorExpirationMs,
        })
      )
    )
  );
  const quota = redisQuotaLayer({
    redisEnabled: config.redisEnabled,
    redisHost: config.redisHost,
    redisPort: config.redisPort,
    redisPassword:
      config.redisPassword === undefined ? undefined : Redacted.value(config.redisPassword),
  });
  const admission = admissionLayer({
    enabled: config.rateLimitEnabled,
    limit: config.quotaCapacity,
    windowMs: config.quotaRefillMs,
    fallback: {
      capacity: config.quotaFallbackCapacity,
      refillMs: config.quotaFallbackRefillMs,
      maxVisitors: config.quotaFallbackMaxVisitors,
    },
  }).pipe(Layer.provide(Layer.merge(admissionTelemetryLayer, quota)));
  const probe = Layer.unwrap(
    Effect.gen(function* () {
      const search = yield* OpenSearchGateway;
      const consumers = yield* NatsProjectionConsumer;
      const { catalogue } = yield* Backfills;
      return availabilityProbeLayer(
        {
          opensearch: () => search.check(),
          nats: () => consumers.check(),
          otel: () =>
            Effect.succeed(
              options.enableOtel === false || !config.otelEndpoint || options.otelHealthy === true
            ),
        },
        catalogue
      );
    })
  ).pipe(Layer.provide(Layer.mergeAll(search, consumers, backfills)));
  return Layer.mergeAll(
    catalogue,
    admission,
    tombstoneSweep,
    backfills,
    backfillSupervisorLayer.pipe(Layer.provide(backfills)),
    quotaUsageTelemetryLayer.pipe(Layer.provide(quota)),
    availabilityLayer.pipe(Layer.provide(probe))
  ).pipe(Layer.provide(gatewayTracingLayer));
}

export async function createApp(
  config: Config,
  options: AppOptions = {}
): Promise<FastifyInstance> {
  const app = await createHttpApp(config, gatewayLayer(config, options), options);
  app.connectionsState.connectionsInitialized = true;
  return app;
}
