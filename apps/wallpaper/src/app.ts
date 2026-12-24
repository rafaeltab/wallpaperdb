import { serviceAuthenticator } from '@wallpaperdb/auth/service';
import { Effect, Layer } from 'effect';
import { creationLayer, WorkflowHealth } from './capabilities/creation/index.js';
import { deletionLayer, ErasureHealth } from './capabilities/deletion/index.js';
import { contributorErasureLayer } from './adapters/contributor-erasure/index.js';
import { workflowPostgresLayer } from './adapters/workflow/index.js';
import { assetWorkflowLayer } from './adapters/asset-workflow/index.js';
import { publishedOutboxLayer, retentionWorkerLayer } from './adapters/retention/index.js';
import { RetentionHealth, retentionLayer } from './capabilities/retention/index.js';
import { creatorAuthenticationLayer } from './adapters/creators/index.js';
import { dependencyProbeLayer } from './adapters/dependencies/index.js';
import { availabilityLayer } from './capabilities/availability/index.js';
import type { Config } from './config.js';
import { createHttpApp, registerCreationHttp } from './http/index.js';
import { tracingLayer } from './runtime.js';

interface AppOptions {
  readonly logger?: boolean;
  readonly signal?: AbortSignal;
  readonly otelHealthy?: boolean;
  readonly shutdownTimeoutMs?: number;
}
export function wallpaperLayer(config: Config, options: AppOptions = {}) {
  return availabilityLayer.pipe(
    Layer.provide(
      dependencyProbeLayer({
        databaseUrl: config.databaseUrl,
        natsUrl: config.natsUrl,
        serviceName: config.otelServiceName,
        otelHealthy:
          config.nodeEnv === 'test' || !config.otelEndpoint || options.otelHealthy === true,
      })
    ),
    Layer.provideMerge(tracingLayer)
  );
}
/** Readiness covers the workflow's transport, contributor erasure and retention. */
const workersHealthLayer = Layer.effect(
  WorkflowHealth,
  Effect.gen(function* () {
    const workflow = yield* WorkflowHealth;
    const erasure = yield* ErasureHealth;
    const retention = yield* RetentionHealth;
    return {
      check: () =>
        Effect.all([workflow.check(), erasure.check(), retention.check()]).pipe(
          Effect.map((checks) => checks.every(Boolean))
        ),
    };
  })
);
export function createApp(config: Config, options: AppOptions = {}) {
  return createHttpApp(
    { nodeEnv: config.nodeEnv, port: config.port },
    wallpaperLayer(config, options),
    {
      ...options,
      configure: config.workflow
        ? async (app) => {
            const workflow = config.workflow;
            if (!workflow) return;
            const persistence = workflowPostgresLayer({
              ...workflow,
              databaseUrl: config.databaseUrl,
              leaseMs: 30000,
            });
            const creation = creationLayer(workflow.ownerNamespace).pipe(
              Layer.provide(persistence)
            );
            const assetWorkflow = assetWorkflowLayer({
              ...workflow,
              natsUrl: config.natsUrl,
            }).pipe(Layer.provide(creation), Layer.provide(persistence));
            const contributorErasure = contributorErasureLayer({
              ...workflow,
              natsUrl: config.natsUrl,
            }).pipe(
              Layer.provide(deletionLayer(workflow.ownerNamespace)),
              Layer.provide(persistence)
            );
            const retention = retentionWorkerLayer({ pollMs: 60_000, retryMs: 1000 }).pipe(
              Layer.provide(retentionLayer),
              Layer.provide(publishedOutboxLayer({ databaseUrl: config.databaseUrl }))
            );
            const services = Layer.mergeAll(
              creation,
              workersHealthLayer.pipe(
                Layer.provide(Layer.mergeAll(assetWorkflow, contributorErasure, retention))
              ),
              creatorAuthenticationLayer(workflow.identityProviders)
            ).pipe(Layer.provideMerge(tracingLayer));
            await registerCreationHttp(app, services, {
              monitorWorkflow: true,
              contributorReads: {
                authenticate: serviceAuthenticator({ user: config.userExportServiceToken }),
                contributorNamespace: workflow.ownerNamespace,
              },
            });
          }
        : undefined,
    }
  );
}
