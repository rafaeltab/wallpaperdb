import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import {
  AssetHealth,
  pictureAuthorityLayer,
  s3AssetsLayer,
  sharpTransformerLayer,
} from './adapters/assets/index.js';
import { CatalogPostgresLayer } from './adapters/catalog/index.js';
import {
  AnalysisInputPublisherHealth,
  analysisInputPublisherLayer,
  CapabilityPublisherHealth,
  capabilityPublisherLayer,
  ConsumerHealth,
  EventsHealth,
  OutboxHealth,
  natsConsumerLayer,
  natsEventsLayer,
  natsOutboxLayer,
} from './adapters/events/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import { CatalogHealth } from './capabilities/catalog/index.js';
import type { Config } from './config.js';
import { deliveryLayer } from './capabilities/delivery/index.js';
import { createHttpApp } from './http/index.js';
import { tracingLayer } from './runtime.js';
import { monitorLayer } from './monitor.js';
import { clerkAuthorLayer, AuthorAuthenticationHealth } from './adapters/authors/index.js';
import { lifecyclePostgresLayer } from './adapters/lifecycle/index.js';
import { lifecycleLayer } from './capabilities/lifecycle/index.js';
import {
  protectedCommandsLayer,
  ProtectedCommandHealth,
  operatorWebhookLayer,
  OperatorNotificationHealth,
} from './adapters/commands/index.js';

import { lifecycleSourceInspectionLayer } from './source-lifecycle.js';
import { cleanupLayer } from './capabilities/cleanup/index.js';
import {
  cleanupPostgresLayer,
  cleanupWorkerLayer,
  CleanupHealth,
} from './adapters/cleanup/index.js';
import {
  AnnouncementAlertHealth,
  announcementAlertsLayer,
  announcementPostgresLayer,
  ReannouncementHealth,
  reannouncementPostgresLayer,
  reannouncementWorkerLayer,
} from './adapters/announcements/index.js';
import { analysisInputPostgresLayer } from './adapters/analysis-inputs/index.js';
import { analysisInputsLayer } from './capabilities/analysis-inputs/index.js';
import {
  resolveRenditionLimits,
  sourcesLayer,
  temporaryPicturesLayer,
  withoutHdrModels,
} from './capabilities/sources/index.js';
import { firstSourcesLayer } from './capabilities/first-sources/index.js';
import { makeMaterializationLayer } from './capabilities/materialization/index.js';
import {
  materializationPostgresLayer,
  materializationWorkerLayer,
  MaterializationHealth,
} from './adapters/materialization/index.js';
import { openHdrToolchain, processNativeWorkLayer } from './adapters/native/index.js';
import { makeBulkGenerationLayer } from './capabilities/bulk-generation/index.js';
import {
  bulkGenerationPostgresLayer,
  bulkGenerationWorkerLayer,
  BulkGenerationHealth,
} from './adapters/bulk-generation/index.js';
import { makeInspectionLayer } from './capabilities/inspection/index.js';
import {
  inspectionPostgresLayer,
  inspectionWorkerLayer,
  supplementaryInspectorLayer,
  InspectionHealth,
} from './adapters/inspection/index.js';
import {
  createStagedByteBudget,
  pictureCropLayer,
  sourcePostgresLayer,
  sourceStorageLayer,
  renditionProcessorLayer,
  sourceConfirmationsLayer,
  SourceConfirmationHealth,
} from './adapters/sources/index.js';

class AuthorityHealth extends Context.Service<
  AuthorityHealth,
  { readonly check: () => Effect.Effect<boolean>; readonly identity: () => Effect.Effect<boolean> }
>()('wallpaperdb.asset.composition.AuthorityHealth') {}
function authorityComposition(config: Config) {
  const authority = config.authority;
  if (!authority)
    return {
      operations: Layer.succeed(AuthorityHealth, {
        check: () => Effect.succeed(true),
        identity: () => Effect.succeed(true),
      }),
      authors: undefined,
      sourceAuthors: undefined,
      pictureAuthors: undefined,
      firstSources: undefined,
      inspection: undefined,
      bulkGeneration: undefined,
      analysisInputs: undefined,
      announcements: undefined,
      native: processNativeWorkLayer(),
    };
  const persistence = lifecyclePostgresLayer({
    databaseUrl: config.databaseUrl,
    revision: authority.identity,
    ...authority.delivery,
    leaseMs: 30000,
  });
  const lifecycle = lifecycleLayer({
    assetTypes: authority.assetTypes,
    revision: authority.identity,
    applications: Object.fromEntries(
      Object.entries(authority.applications).map(
        ([id, { ownerNamespace, allowedOperations, allowedTypes }]) => [
          id,
          { ownerNamespace, allowedOperations, allowedTypes },
        ]
      )
    ),
  }).pipe(Layer.provide(persistence));
  const commandOptions = {
    url: config.natsUrl,
    credential: authority.broker.service,
    applications: authority.applications,
    maxAckPending: authority.broker.maxAckPending,
    ...authority.delivery,
  };
  const commands = protectedCommandsLayer(commandOptions).pipe(
    Layer.provide(Layer.merge(lifecycle, persistence))
  );
  const hdrTools = config.hdrToolchainDir ? { hdrToolchainDir: config.hdrToolchainDir } : {};
  const support = {
    renditionLimits: authority.renditionProcessing,
    capabilityCode: config.capabilityCode,
    ...hdrTools,
  };
  const sourcePersistence = sourcePostgresLayer({
    databaseUrl: config.databaseUrl,
    ...support,
    ...authority.delivery,
    leaseMs: 30000,
  });
  // The process's one limiter spans intake, on-request transforms, supplementary inspection,
  // materialization and legacy delivery.
  const native = processNativeWorkLayer(authority.nativeProcessing);
  const stagedBudget = createStagedByteBudget(authority.sourceOperations.maxStagedBytes);
  const sourceStorage = sourceStorageLayer({
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    accessKeyId: config.s3AccessKeyId,
    secretAccessKey: config.s3SecretAccessKey,
    bucket: config.s3Bucket,
    reclamationTimeoutMs: authority.sourceOperations.reclamationTimeoutMs,
    transferTimeoutMs: authority.sourceOperations.transferTimeoutMs,
    maxConcurrentTransfers: authority.sourceOperations.maxConcurrentTransfers,
    stagedBudget,
    inspectionTimeoutMs: authority.inspection.timeoutMs,
    ...hdrTools,
  }).pipe(Layer.provide(native));
  const renditionProcessor = renditionProcessorLayer({
    timeoutMs: authority.renditionProcessing.timeoutMs,
    stagedBudget,
    ...hdrTools,
  }).pipe(Layer.provide(Layer.merge(native, sourceStorage)));
  // Without the HDR tools nothing HDR can be admitted, so Asset must not offer it either.
  const types = config.hdrToolchainDir
    ? authority.assetTypes
    : Object.fromEntries(
        Object.entries(authority.assetTypes).map(([type, policy]) => [
          type,
          withoutHdrModels(policy),
        ])
      );
  const sources = sourcesLayer({
    revision: authority.identity,
    types,
    readLifetimeMs: authority.sourceOperations.readLifetimeMs,
    renditionLimits: authority.renditionProcessing,
    reuseQualityGate: authority.renditionReuse,
  }).pipe(Layer.provide(Layer.mergeAll(sourcePersistence, sourceStorage, renditionProcessor)));
  const temporaryPictures = temporaryPicturesLayer({ types }).pipe(
    Layer.provide(
      Layer.mergeAll(
        sourcePersistence,
        sourceStorage,
        pictureCropLayer({
          timeoutMs: authority.renditionProcessing.timeoutMs,
          stagedBudget,
          ...hdrTools,
        }).pipe(Layer.provide(native))
      )
    )
  );
  const firstSources = firstSourcesLayer({
    applicationId: 'user',
    assetType: 'picture',
    limits: resolveRenditionLimits(authority.renditionProcessing),
  }).pipe(Layer.provide(Layer.merge(persistence, sources)));
  const sourcePublisher = sourceConfirmationsLayer(commandOptions).pipe(
    Layer.provide(sourcePersistence)
  );
  const analysisInputPersistence = analysisInputPostgresLayer({ databaseUrl: config.databaseUrl });
  const analysisInputs = {
    persistence: analysisInputPersistence,
    services: analysisInputsLayer({
      readLifetimeMs: authority.sourceOperations.readLifetimeMs,
    }).pipe(
      Layer.provide(Layer.mergeAll(analysisInputPersistence, sourcePersistence, sourceStorage))
    ),
  };
  const announcements = announcementPostgresLayer({ databaseUrl: config.databaseUrl });
  const announcementAlerts = announcementAlertsLayer(commandOptions).pipe(
    Layer.provide(announcements)
  );
  const reannouncement = reannouncementWorkerLayer(authority.delivery).pipe(
    Layer.provide(
      reannouncementPostgresLayer({
        databaseUrl: config.databaseUrl,
        configuration: authority.identity,
        ...support,
        // Renewed by polls once a third of it has passed.
        leaseMs: Math.max(30000, 4 * authority.delivery.pollMs),
        maxPending: 100,
      })
    )
  );
  const cleanupPersistence = cleanupPostgresLayer({
    databaseUrl: config.databaseUrl,
    ...authority.delivery,
    leaseMs: authority.sourceOperations.reclamationTimeoutMs + 30000,
  });
  const cleanup = cleanupLayer.pipe(Layer.provide(Layer.merge(cleanupPersistence, sourceStorage)));
  const reclamation = cleanupWorkerLayer(commandOptions).pipe(
    Layer.provide(Layer.merge(cleanup, cleanupPersistence))
  );
  const inspectionPersistence = inspectionPostgresLayer({
    databaseUrl: config.databaseUrl,
    ...support,
    ...authority.delivery,
    // A claim outlives one complete per-file inspection deadline.
    leaseMs: authority.inspection.timeoutMs + 30000,
  });
  const inspection = makeInspectionLayer(authority.renditionProcessing).pipe(
    Layer.provide(
      Layer.mergeAll(
        inspectionPersistence,
        supplementaryInspectorLayer({
          ...authority.inspection,
          stagedBudget,
          ...hdrTools,
        }).pipe(Layer.provide(Layer.merge(native, sourceStorage))),
        renditionProcessor
      )
    )
  );
  const inspectionWorker = inspectionWorkerLayer(commandOptions).pipe(
    Layer.provide(Layer.merge(inspection, inspectionPersistence))
  );
  const materializationPersistence = materializationPostgresLayer({
    databaseUrl: config.databaseUrl,
    ...authority.delivery,
    // A claim outlives one complete per-file processing deadline; each file renews it.
    leaseMs: authority.renditionProcessing.timeoutMs + 30000,
  });
  const materialization = makeMaterializationLayer(
    authority.materialization,
    authority.renditionProcessing
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        materializationPersistence,
        sourcePersistence,
        sourceStorage,
        renditionProcessor
      )
    )
  );
  const materializationWorker = materializationWorkerLayer(commandOptions).pipe(
    Layer.provide(Layer.merge(materialization, materializationPersistence))
  );
  const bulkGenerationPersistence = bulkGenerationPostgresLayer({
    databaseUrl: config.databaseUrl,
    leaseMs: 30000,
  });
  const bulkGeneration = makeBulkGenerationLayer(authority.materialization).pipe(
    Layer.provide(bulkGenerationPersistence)
  );
  const planner = bulkGenerationWorkerLayer(commandOptions).pipe(
    Layer.provide(Layer.merge(bulkGeneration, bulkGenerationPersistence))
  );
  const notifications = operatorWebhookLayer({
    ...commandOptions,
    target: authority.operatorNotification,
  });
  const authentication = clerkAuthorLayer(Object.values(authority.identityProviders));
  const operations = Layer.effect(
    AuthorityHealth,
    Effect.gen(function* () {
      const command = yield* ProtectedCommandHealth;
      const notification = yield* OperatorNotificationHealth;
      const identity = yield* AuthorAuthenticationHealth;
      const sourceConfirmation = yield* SourceConfirmationHealth;
      const cleanupHealth = yield* CleanupHealth;
      const inspectionHealth = yield* InspectionHealth;
      const materializationHealth = yield* MaterializationHealth;
      const planning = yield* BulkGenerationHealth;
      const alerts = yield* AnnouncementAlertHealth;
      const reannouncing = yield* ReannouncementHealth;
      return {
        identity: identity.check,
        check: () =>
          Effect.all([
            command.check(),
            notification.check(),
            sourceConfirmation.check(),
            cleanupHealth.check(),
            inspectionHealth.check(),
            materializationHealth.check(),
            planning.check(),
            alerts.check(),
            reannouncing.check(),
          ]).pipe(Effect.map((values) => values.every(Boolean))),
      };
    })
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        commands,
        notifications,
        authentication,
        sourcePublisher,
        reclamation,
        inspectionWorker,
        materializationWorker,
        planner,
        announcementAlerts,
        reannouncement
      )
    )
  );
  const inspectedLifecycle = lifecycleSourceInspectionLayer.pipe(
    Layer.provide(Layer.merge(lifecycle, sources))
  );
  const authors = Layer.merge(inspectedLifecycle, authentication);
  const sourceAuthors = Layer.merge(sources, authentication);
  const pictureAuthors = Layer.merge(temporaryPictures, authentication);
  return {
    operations,
    authors,
    sourceAuthors,
    pictureAuthors,
    firstSources,
    inspection,
    bulkGeneration,
    analysisInputs,
    announcements,
    native,
  };
}

interface AppOptions {
  readonly logger?: boolean;
  readonly signal?: AbortSignal;
  readonly otelHealthy?: boolean;
  readonly shutdownTimeoutMs?: number;
}
export function assetLayer(
  config: Config,
  options: AppOptions = {},
  authority = authorityComposition(config)
) {
  const catalog = CatalogPostgresLayer({
    databaseUrl: config.databaseUrl,
    assetBuckets: { wallpapers: config.s3Bucket, profilePictures: config.profilePictureBucket },
  });
  const assets = s3AssetsLayer({
    endpoint: config.s3Endpoint,
    region: config.s3Region,
    accessKeyId: config.s3AccessKeyId,
    secretAccessKey: config.s3SecretAccessKey,
    bucket: config.s3Bucket,
  });
  const delivery = deliveryLayer({
    maxResizeWidth: config.maxResizeWidth,
    maxResizeHeight: config.maxResizeHeight,
    maxOutputPixels: config.maxResizeWidth * config.maxResizeHeight,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        catalog,
        assets,
        sharpTransformerLayer({ maxInputPixels: 268402689 }).pipe(Layer.provide(authority.native)),
        pictureAuthorityLayer({
          origin: config.userServiceUrl,
          token: config.userAssetServiceToken,
        })
      )
    )
  );
  const eventOptions = {
    url: config.natsUrl,
    stream: config.natsStream,
    serviceName: config.otelServiceName,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  };
  const events = natsEventsLayer(eventOptions);
  const consumers = natsConsumerLayer(eventOptions).pipe(
    Layer.provide(Layer.merge(catalog, events))
  );
  const outbox = natsOutboxLayer(eventOptions).pipe(Layer.provide(Layer.merge(catalog, events)));
  const analysisInputPublisher = authority.analysisInputs
    ? analysisInputPublisherLayer({ ...eventOptions, stream: config.assetStream }).pipe(
        Layer.provide(Layer.merge(authority.analysisInputs.persistence, events))
      )
    : Layer.succeed(AnalysisInputPublisherHealth, { check: () => Effect.succeed(true) });
  const capabilityPublisher = authority.announcements
    ? capabilityPublisherLayer({ ...eventOptions, stream: config.assetStream }).pipe(
        Layer.provide(Layer.merge(authority.announcements, events))
      )
    : Layer.succeed(CapabilityPublisherHealth, { check: () => Effect.succeed(true) });
  const probe = Layer.effect(
    AvailabilityProbe,
    Effect.gen(function* () {
      const storage = yield* AssetHealth;
      const database = yield* CatalogHealth;
      const broker = yield* EventsHealth;
      const consumer = yield* ConsumerHealth;
      const publisher = yield* OutboxHealth;
      const analysisInputs = yield* AnalysisInputPublisherHealth;
      const capabilities = yield* CapabilityPublisherHealth;
      const protectedAuthority = yield* AuthorityHealth;
      return AvailabilityProbe.of({
        inspect: () =>
          Effect.all(
            {
              ...(config.authority ? { identity: protectedAuthority.identity() } : {}),
              database: database.check,
              s3: storage
                .check()
                .pipe(
                  Effect.timeout('5 seconds'),
                  Effect.match({ onSuccess: () => true, onFailure: () => false })
                ),
              nats: broker.check(),
              consumer: Effect.all([
                consumer.check(),
                publisher.check(),
                analysisInputs.check(),
                capabilities.check(),
                protectedAuthority.check(),
              ]).pipe(Effect.map((checks) => checks.every(Boolean))),
              otel: Effect.succeed(!config.otelEndpoint || options.otelHealthy === true),
            },
            { concurrency: 'unbounded' }
          ),
      });
    })
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        catalog,
        assets,
        events,
        consumers,
        outbox,
        analysisInputPublisher,
        capabilityPublisher,
        authority.operations
      )
    )
  );
  const services = Layer.merge(delivery, availabilityLayer.pipe(Layer.provide(probe))).pipe(
    Layer.provideMerge(tracingLayer)
  );
  return monitorLayer({ telemetryEnabled: Boolean(config.otelEndpoint) }).pipe(
    Layer.provideMerge(services)
  );
}
export async function createApp(
  config: Config,
  options: AppOptions = {}
): Promise<FastifyInstance> {
  // A deployment never runs with HDR silently turned off.
  if (config.hdrToolchainDir && !(await openHdrToolchain(config.hdrToolchainDir)))
    throw new Error(
      `ASSET_HDR_TOOLCHAIN_DIR ${config.hdrToolchainDir} does not hold the qualified HDR toolchain build. Rebuild it with "make hdr-toolchain", or unset the variable to run without HDR.`
    );
  const authority = authorityComposition(config);
  return createHttpApp(
    { nodeEnv: config.nodeEnv, port: config.port },
    assetLayer(config, options, authority),
    {
      ...options,
      authorServices: authority.authors,
      sourceServices: authority.sourceAuthors,
      temporaryPictureServices: authority.pictureAuthors,
      firstSourceServices: authority.firstSources,
      firstSourceServiceToken: config.firstSourceServiceToken,
      inspectionServices: authority.inspection,
      bulkGenerationServices: authority.bulkGeneration,
      analysisInputServices: authority.analysisInputs?.services,
      analysisServiceToken: config.analysisServiceToken,
    }
  );
}
