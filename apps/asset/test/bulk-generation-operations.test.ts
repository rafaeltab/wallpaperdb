import { Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  BulkGenerationHealth,
  bulkGenerationPostgresLayer,
  bulkGenerationWorkerLayer,
} from '../src/adapters/bulk-generation/index.js';
import {
  OperatorNotificationHealth,
  operatorWebhookLayer,
} from '../src/adapters/commands/index.js';
import {
  BulkGeneration,
  makeBulkGenerationLayer,
} from '../src/capabilities/bulk-generation/index.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'routes a failed bulk generation file to the operator inbox with its run and recovery',
  serviceCompositionTests,
  async () => {
    const received: Record<string, unknown>[] = [];
    await withCleanupOperationsFixture(
      async (request, response) => {
        if (request.headers.authorization !== 'Bearer operator-inbox-token') {
          response.writeHead(401).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200).end();
      },
      async ({ address, authority, pool, url, options, ownWorker }) => {
        const assetId = 'asset_bulk_notice';
        await pool.query(
          `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner')`,
          [assetId]
        );
        const persistence = bulkGenerationPostgresLayer({
          databaseUrl: options.databaseUrl,
          leaseMs: 30000,
        });
        const capability = makeBulkGenerationLayer(authority.materialization).pipe(
          Layer.provide(persistence)
        );
        const commandOptions = {
          url,
          credential: authority.broker.service,
          applications: authority.applications,
          ...authority.delivery,
        };
        const runtime = ManagedRuntime.make(
          Layer.mergeAll(
            capability,
            bulkGenerationWorkerLayer(commandOptions).pipe(
              Layer.provide(Layer.merge(capability, persistence))
            ),
            operatorWebhookLayer({
              ...commandOptions,
              target: {
                url: `http://127.0.0.1:${address.port}/events`,
                token: authority.operatorNotification.token,
              },
            })
          )
        );
        ownWorker(() => runtime.dispose());
        await runtime.runPromise(BulkGenerationHealth);
        await runtime.runPromise(OperatorNotificationHealth);
        const bulk = await runtime.runPromise(BulkGeneration);
        const planned = await runtime.runPromise(
          bulk.plan({
            idempotencyKey: 'bulk-notice-plan',
            scope: { kind: 'asset-ids', assetIds: [assetId] },
          })
        );
        if (planned.kind !== 'created') throw new Error('Expected a plan');
        await expect
          .poll(
            async () => {
              const inspected = await runtime.runPromise(bulk.inspect(planned.plan.planId, {}));
              return inspected.kind === 'plan' ? inspected.readiness : 'missing';
            },
            { timeout: 10000 }
          )
          .toBe('ready');
        const started = await runtime.runPromise(
          bulk.start({ idempotencyKey: 'bulk-notice-start', planId: planned.plan.planId })
        );
        if (started.kind !== 'started') throw new Error('Expected a run');
        const { runId } = started.run;
        await expect
          .poll(
            async () => {
              const { rows } = await pool.query(
                'SELECT status FROM materialization_jobs WHERE asset_id = $1',
                [assetId]
              );
              return rows;
            },
            { timeout: 10000 }
          )
          .toEqual([{ status: 'pending' }]);
        // Per-Asset generation exhausts its attempts for the file.
        await pool.query(
          "UPDATE materialization_jobs SET status = 'quarantined' WHERE asset_id = $1",
          [assetId]
        );
        await expect.poll(() => received.length, { timeout: 10000 }).toBe(1);
        expect(received[0]).toMatchObject({
          kind: 'bulk-generation-quarantine',
          applicationId: 'wallpaper',
          subject: `asset.bulk-generation.${runId}.${assetId}`,
          reason: 'exhausted',
          recovery: 'new-scoped-plan',
          context: {
            occurrence: { source: 'https://wallpaperdb/asset/bulk-generation', id: runId },
            correlationId: runId,
          },
        });
        const read = await runtime.runPromise(bulk.run(runId));
        expect(read).toMatchObject({
          kind: 'run',
          run: { state: 'completed-with-failures', progress: { failed: 1 } },
          failures: [{ assetId, failure: { kind: 'exhausted' } }],
        });
      }
    );
  }
);
