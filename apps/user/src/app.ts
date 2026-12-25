import { Effect, Layer } from 'effect';
import { type Config, pictureImportAccess } from './config.js';
import { Database, databaseLayer } from './adapters/database/index.js';
import {
  brokerLayer,
  eventStoreLayer,
  eventPublisherLayer,
  ownershipConsumerLayer,
  wallpaperHistoryLayer,
  EventsHealth,
  ConsumerHealth,
} from './adapters/events/index.js';
import {
  clerkIdentityDeletionLayer,
  ErasureBrokerHealth,
  erasureBrokerLayer,
  erasureStoreLayer,
  receiptTokensLayer,
  erasureLedgerLayer,
  unconfiguredErasureCommandsLayer,
  unconfiguredErasureLedgerLayer,
} from './adapters/erasure/index.js';
import { ownedRecordsLayer, profileRecordStoreLayer } from './adapters/access-export/index.js';
import { profileStoreLayer, clerkIdentitiesLayer } from './adapters/profiles/index.js';
import { pictureCodecLayer } from './adapters/pictures/index.js';
import {
  assetPicturesLayer,
  pictureImportStoreLayer,
  pictureSourceLayer,
} from './adapters/picture-imports/index.js';
import { accessExportsLayer } from './capabilities/access-export/index.js';
import { Identities, profilesLayer } from './capabilities/profile/index.js';
import {
  ErasureDispatch,
  erasureDispatchLayer,
  ErasureLedger,
  erasureResultsLayer,
  Erasures,
  erasuresLayer,
  IdentityDeletion,
} from './capabilities/erasure/index.js';
import { picturesLayer } from './capabilities/pictures/index.js';
import { PictureImports, pictureImportsLayer } from './capabilities/picture-imports/index.js';
import { Maintenance, maintenanceLayer } from './capabilities/maintenance/index.js';
import { AvailabilityProbe, availabilityLayer } from './capabilities/availability/index.js';
import { createHttpApp } from './http/index.js';
import { Workers, workerLayer } from './workers.js';
import { tracingLayer } from './runtime.js';
import { attachmentPostgresLayer } from './adapters/picture-attachments/store.js';
import { attachmentBrokerLayer } from './adapters/picture-attachments/index.js';
import { pictureAttachmentsLayer } from './capabilities/picture-attachments/index.js';
import { registerAttachmentHttp } from './http/index.js';
import { monitorLayer } from './monitor.js';

export interface AppOptions {
  readonly logger?: boolean;
  readonly signal?: AbortSignal;
  readonly shutdownTimeoutMs?: number;
  readonly otelHealthy?: boolean;
  readonly identities?: Identities;
  readonly identityDeletion?: IdentityDeletion;
  readonly erasureLedger?: ErasureLedger;
  readonly workers?: boolean;
}
/** The attachment workflow's durable state; each caller names the database it runs on. */
const attachmentPersistence = (workflow: NonNullable<Config['attachmentWorkflow']>) =>
  attachmentPostgresLayer({
    ...workflow,
    leaseMs: 30000,
  });
const idleErasureLayer = Layer.merge(
  Layer.succeed(ErasureDispatch, {
    recordDue: () => Effect.succeed({ completed: 0, failed: 0 }),
    sendDue: () => Effect.succeed({ completed: 0, failed: 0 }),
  }),
  Layer.succeed(ErasureBrokerHealth, { check: () => Effect.succeed(true) })
);

const unconfiguredErasureLayer = erasureDispatchLayer.pipe(
  Layer.provide(unconfiguredErasureCommandsLayer),
  Layer.merge(Layer.succeed(ErasureBrokerHealth, { check: () => Effect.succeed(true) }))
);

function ledgerLayer({ attachmentWorkflow, natsUrl }: Config) {
  if (!attachmentWorkflow) return unconfiguredErasureLedgerLayer;
  const { credential, natsUrl: ledgerUrl = natsUrl } = attachmentWorkflow.erasureLedger;
  return erasureLedgerLayer({ ...credential, natsUrl: ledgerUrl });
}

function erasureTransportLayer(config: Config) {
  const { attachmentWorkflow, natsUrl } = config;
  if (!attachmentWorkflow) return unconfiguredErasureLayer;
  const { credential, contributorErasure, erasureLedger: _, ...delivery } = attachmentWorkflow;
  return erasureDispatchLayer.pipe(
    Layer.provideMerge(
      erasureBrokerLayer({
        ...delivery,
        natsUrl,
        asset: credential,
        wallpaper: contributorErasure.credential,
      }).pipe(
        Layer.provide(Layer.merge(erasureResultsLayer, attachmentPersistence(attachmentWorkflow)))
      )
    )
  );
}

export function userLayer(config: Config, options: AppOptions = {}) {
  const database = databaseLayer({ databaseUrl: config.databaseUrl });
  const profilePolicy = {
    profileHandleMinLength: config.profileHandleMinLength,
    profileHandleMaxLength: config.profileHandleMaxLength,
    profileDisplayNameMaxLength: config.profileDisplayNameMaxLength,
    profileBiographyMaxLength: config.profileBiographyMaxLength,
    profileRetainedAliasLimit: config.profileRetainedAliasLimit,
    profileEvidenceRetentionDays: config.profileEvidenceRetentionDays,
    profilePictureMaxBytes: config.profilePictureMaxBytes,
    profilePictureMaxPixels: config.profilePictureMaxPixels,
    profilePictureMaxDecodedBytes: config.profilePictureMaxDecodedBytes,
  };
  const eventOptions = {
    url: config.natsUrl,
    stream: config.natsStream,
    serviceName: config.otelServiceName,
    shutdownTimeoutMs: options.shutdownTimeoutMs,
  };
  const broker = brokerLayer(eventOptions);
  const publisher = eventPublisherLayer().pipe(Layer.provide(Layer.merge(database, broker)));
  const history = wallpaperHistoryLayer(eventOptions).pipe(Layer.provide(broker));
  const profiles = profilesLayer(profilePolicy).pipe(
    Layer.provide(
      Layer.merge(
        profileStoreLayer(profilePolicy).pipe(Layer.provide(database)),
        options.identities
          ? Layer.succeed(Identities, options.identities)
          : clerkIdentitiesLayer({ clerkSecretKey: config.clerkSecretKey })
      )
    )
  );
  const erasureStore = erasureStoreLayer.pipe(Layer.provide(database));
  const erasures = erasuresLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        erasureStore,
        receiptTokensLayer,
        options.identityDeletion
          ? Layer.succeed(IdentityDeletion, options.identityDeletion)
          : clerkIdentityDeletionLayer({ clerkSecretKey: config.clerkSecretKey })
      )
    )
  );
  const erasureTransport =
    options.workers === false
      ? idleErasureLayer
      : erasureTransportLayer(config).pipe(
          Layer.provide(
            Layer.mergeAll(
              erasureStore,
              database,
              options.erasureLedger
                ? Layer.succeed(ErasureLedger, options.erasureLedger)
                : ledgerLayer(config)
            )
          )
        );
  const pictures = picturesLayer({
    profilePictureMaxBytes: config.profilePictureMaxBytes,
  }).pipe(
    Layer.provide(
      pictureCodecLayer({
        maxBytes: config.profilePictureMaxBytes,
        maxPixels: config.profilePictureMaxPixels,
        maxDecodedBytes: config.profilePictureMaxDecodedBytes,
      })
    )
  );
  // Without the attachment workflow there is no Asset to import into, so imports stay pending.
  const access = pictureImportAccess(config);
  const assetCallTimeoutMs = 60_000;
  const imports =
    config.attachmentWorkflow && access
      ? pictureImportsLayer({
          // A lease outlives the slowest step: a download, a minute's conversion and two calls.
          leaseDurationMs: config.profilePictureImportTimeoutMs + 60_000 + 2 * assetCallTimeoutMs,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              pictures,
              pictureAttachmentsLayer.pipe(
                Layer.provide(attachmentPersistence(config.attachmentWorkflow))
              ),
              pictureImportStoreLayer,
              pictureSourceLayer({
                maxBytes: config.profilePictureMaxBytes,
                timeoutMs: config.profilePictureImportTimeoutMs,
                allowedHosts: config.profilePictureImportHosts,
              }),
              assetPicturesLayer({ ...access, timeoutMs: assetCallTimeoutMs })
            )
          ),
          Layer.provide(database)
        )
      : Layer.succeed(PictureImports, { run: () => Effect.succeed({ failed: 0 }) });
  const accessExports = accessExportsLayer({
    profileEvidenceRetentionDays: config.profileEvidenceRetentionDays,
  }).pipe(
    Layer.provide(
      Layer.merge(
        profileRecordStoreLayer.pipe(Layer.provide(database)),
        ownedRecordsLayer({
          token: config.userExportServiceToken,
          wallpaperUrl: config.wallpaperServiceUrl,
          assetUrl: config.assetServiceUrl,
        })
      )
    )
  );
  const maintenance = maintenanceLayer({ retentionDays: config.profileEvidenceRetentionDays }).pipe(
    Layer.provide(
      Layer.mergeAll(profiles, eventStoreLayer().pipe(Layer.provide(database)), publisher, history)
    )
  );
  const consumer = ownershipConsumerLayer(eventOptions).pipe(
    Layer.provide(Layer.merge(maintenance, broker))
  );
  const workers =
    options.workers === false
      ? Layer.succeed(Workers, { check: () => Effect.succeed(true) })
      : Layer.unwrap(
          Effect.gen(function* () {
            const jobs = yield* Maintenance;
            const pictureImports = yield* PictureImports;
            const erasure = yield* Erasures;
            const dispatch = yield* ErasureDispatch;
            return workerLayer(
              [
                {
                  name: 'profile-publication',
                  intervalMs: 1000,
                  run: (stopping) =>
                    jobs.publishPending(stopping).pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'alias-expiry',
                  intervalMs: 1000,
                  run: (stopping) =>
                    jobs
                      .expireAliases(new Date(), stopping)
                      .pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'picture-import',
                  intervalMs: 1000,
                  run: (stopping) =>
                    pictureImports.run(stopping).pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'event-retention',
                  intervalMs: 1000,
                  run: (stopping) =>
                    jobs
                      .cleanupEvents(new Date(), stopping)
                      .pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'publication-retention',
                  intervalMs: 1000,
                  run: (stopping) =>
                    jobs.prunePublications(new Date(), stopping).pipe(Effect.as(true)),
                },
                {
                  name: 'erasure-ledger',
                  intervalMs: 1000,
                  run: (stopping) =>
                    dispatch.recordDue(stopping).pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'identity-deletion',
                  intervalMs: 1000,
                  run: (stopping) =>
                    erasure
                      .deleteIdentities(stopping)
                      .pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'erasure-commands',
                  intervalMs: 1000,
                  run: (stopping) =>
                    dispatch.sendDue(stopping).pipe(Effect.map((result) => result.failed === 0)),
                },
                {
                  name: 'deleted-wallpaper-retention',
                  intervalMs: 60_000,
                  run: () => jobs.forgetDeletedWallpapers().pipe(Effect.as(true)),
                },
                {
                  name: 'erasure-retention',
                  intervalMs: 60_000,
                  run: () => erasure.removeExpired().pipe(Effect.as(true)),
                },
              ],
              options.shutdownTimeoutMs
            );
          })
        ).pipe(Layer.provide(Layer.mergeAll(maintenance, imports, erasures, erasureTransport)));
  const probe = Layer.effect(
    AvailabilityProbe,
    Effect.gen(function* () {
      const db = yield* Database;
      const brokerHealth = yield* EventsHealth;
      const consumerHealth = yield* ConsumerHealth;
      const workerHealth = yield* Workers;
      const erasureHealth = yield* ErasureBrokerHealth;
      return AvailabilityProbe.of({
        inspect: () =>
          Effect.all(
            {
              database: db.check,
              nats: brokerHealth.check(),
              workers: Effect.all([
                consumerHealth.check(),
                workerHealth.check(),
                erasureHealth.check(),
              ]).pipe(Effect.map((checks) => checks.every(Boolean))),
              otel: Effect.succeed(!config.otelEndpoint || options.otelHealthy === true),
            },
            { concurrency: 'unbounded' }
          ),
      });
    })
  ).pipe(Layer.provide(Layer.mergeAll(database, broker, consumer, workers, erasureTransport)));
  const services = Layer.mergeAll(
    profiles,
    pictures,
    erasures,
    accessExports,
    maintenance,
    availabilityLayer.pipe(Layer.provide(probe))
  ).pipe(Layer.provideMerge(database), Layer.provideMerge(tracingLayer));
  return Layer.merge(
    services,
    monitorLayer({ telemetryEnabled: Boolean(config.otelEndpoint) }).pipe(Layer.provide(services))
  );
}
export function createApp(config: Config, options: AppOptions = {}) {
  return createHttpApp(
    {
      nodeEnv: config.nodeEnv,
      port: config.port,
      clerkSecretKey: config.clerkSecretKey,
      clerkWebhookSigningSecret: config.clerkWebhookSigningSecret,
      gatewayBackfillServiceToken: config.gatewayBackfillServiceToken,
    },
    userLayer(config, options),
    {
      ...options,
      configure: config.attachmentWorkflow
        ? async (app) => {
            const workflow = config.attachmentWorkflow;
            if (!workflow) return;
            const database = databaseLayer({ databaseUrl: config.databaseUrl });
            const persistence = attachmentPersistence(workflow).pipe(Layer.provide(database));
            const erasureResults = erasureResultsLayer.pipe(
              Layer.provide(erasureStoreLayer),
              Layer.provide(database)
            );
            const attachments = pictureAttachmentsLayer.pipe(Layer.provide(persistence));
            const services = attachmentBrokerLayer({ ...workflow, natsUrl: config.natsUrl }).pipe(
              Layer.provideMerge(attachments),
              Layer.provide(Layer.merge(persistence, erasureResults)),
              Layer.provideMerge(tracingLayer)
            );
            await registerAttachmentHttp(app, services, true);
          }
        : undefined,
    }
  );
}
