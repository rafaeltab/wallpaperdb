import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  inspectionPostgresLayer,
  inspectionWorkerLayer,
  InspectionHealth,
} from '../src/adapters/inspection/index.js';
import {
  operatorWebhookLayer,
  OperatorNotificationHealth,
} from '../src/adapters/commands/index.js';
import {
  Inspection,
  InspectionFailure,
  SupplementaryInspector,
  inspectionLayer,
} from '../src/capabilities/inspection/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { runOperator } from '../scripts/operator.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import { unusedRenditionProcessorLayer } from './fixtures/controlled-sources.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'routes exhausted inspection to the authenticated operator inbox and resumes only after deliberate recovery',
  serviceCompositionTests,
  async () => {
    const received: { kind: string; applicationId: string; subject: string; context?: unknown }[] =
      [];
    const origin = {
      occurrence: { source: 'https://test/asset/authors', id: 'acceptance-origin' },
      correlationId: 'inspection-origin',
    };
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
      async ({
        address,
        raw,
        authority,
        postgres,
        pool,
        url,
        directory,
        options,
        lifecycle,
        sources,
        ownWorker,
      }) => {
        const created = await lifecycle.runPromise(
          LifecycleStore.use((store) =>
            store.accept({
              revision: authority.identity,
              applicationId: 'wallpaper',
              canonical: 'inspection-notice',
              correlation: { commandId: 'inspection-notice', applicationReference: '' },
              decision: {
                kind: 'create',
                assetType: 'wallpaper',
                owner: { namespace: 'clerk-test', subject: 'owner' },
              },
              context: { occurrence: { source: 'https://test/wallpaper', id: 'create' } },
            })
          )
        );
        if (created.outcome !== 'created') throw new Error('Expected Asset');
        await sources.runPromise(
          SourceStore.use((store) =>
            store.transact(created.assetId, null, (state) => {
              if (!state) throw new Error('Expected Asset');
              state.sources.push({
                sourceId: 'source_notice',
                layout: 'asset-layout-1',
                facts: {
                  model: 'sdr-png',
                  mimeType: 'image/png',
                  width: 4,
                  height: 3,
                  byteLength: 10,
                  digest: 'c'.repeat(64),
                },
              });
              state.sources.push({
                sourceId: 'source_unroutable',
                layout: 'asset-layout-1',
                facts: {
                  model: 'sdr-png',
                  mimeType: 'image/png',
                  width: 4,
                  height: 3,
                  byteLength: 10,
                  digest: 'd'.repeat(64),
                },
              });
              state.defaultSourceId = 'source_notice';
              state.deliveryRevision = '1';
              state.sourceSetRevision = '1';
              return { state, result: undefined, cleanupContext: origin };
            })
          )
        );
        // An older quarantine of an active Source whose application is no longer configured
        // keeps the worker unhealthy without holding back routable notices.
        await pool.query(
          `UPDATE source_inspections SET application_id = 'retired', status = 'quarantined',
           attempts = 2, available_at = now() - interval '1 hour'
         WHERE source_id = 'source_unroutable'`
        );
        let failing = true,
          calls = 0;
        const persistence = inspectionPostgresLayer(options);
        const capability = inspectionLayer.pipe(
          Layer.provide(unusedRenditionProcessorLayer),
          Layer.provide(
            Layer.merge(
              persistence,
              Layer.succeed(SupplementaryInspector, {
                reserve: (work) => work,
                inspect: () =>
                  Effect.suspend(() => {
                    calls++;
                    return failing
                      ? Effect.fail(
                          new InspectionFailure({
                            operation: 'fixture-outage',
                            cause: 'controlled dependency outage',
                          })
                        )
                      : Effect.succeed({
                          kind: 'inspected' as const,
                          facts: {
                            range: 'sdr' as const,
                            gamut: 'srgb' as const,
                            depth: { kind: 'single' as const, bits: 8 },
                            alpha: 'opaque' as const,
                          },
                        });
                  }),
              })
            )
          )
        );
        const commandOptions = {
          url,
          credential: authority.broker.service,
          applications: authority.applications,
          ...authority.delivery,
        };
        const runtime = ManagedRuntime.make(
          Layer.merge(
            inspectionWorkerLayer(commandOptions).pipe(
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
        await runtime.runPromise(InspectionHealth);
        await runtime.runPromise(OperatorNotificationHealth);
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(1);
        expect(received[0]).toMatchObject({
          kind: 'inspection-quarantine',
          applicationId: 'wallpaper',
          subject: 'asset.inspection.source_notice',
          reason: 'exhausted',
          context: origin,
        });
        expect(calls).toBe(2);
        const status = async () =>
          (
            await pool.query(
              `SELECT status FROM source_inspections WHERE source_id = 'source_notice'`
            )
          ).rows[0]?.status;
        expect(await status()).toBe('quarantined');
        // Quarantine stops automatic attempts until deliberate recovery: a complete inspection
        // pass finds nothing to claim.
        const pass = ManagedRuntime.make(capability);
        try {
          expect(await pass.runPromise(Inspection.use((inspection) => inspection.run(1)))).toEqual({
            completed: 0,
            failed: 0,
          });
        } finally {
          await pass.dispose();
        }
        expect(calls).toBe(2);
        const path = join(directory, 'authority.json');
        await writeFile(path, JSON.stringify(raw), { mode: 0o600 });
        process.env.DATABASE_URL = postgres.getConnectionUri();
        expect(
          await runOperator([
            'recover-inspection',
            '--id',
            'source_notice',
            '--authority-file',
            path,
          ])
        ).toEqual({ recovered: true });
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(2);
        expect(calls).toBe(4);
        failing = false;
        expect(
          await runOperator([
            'recover-inspection',
            '--id',
            'source_notice',
            '--authority-file',
            path,
          ])
        ).toEqual({ recovered: true });
        await expect.poll(status, { timeout: 5000 }).toBe('inspected');
        expect(calls).toBe(5);
        expect(
          await runOperator([
            'recover-inspection',
            '--id',
            'source_unknown',
            '--authority-file',
            path,
          ])
        ).toEqual({ recovered: false });
        await expect(
          runOperator(['recover-inspection', '--id', 'not a source', '--authority-file', path])
        ).rejects.toThrow('DATABASE_URL and exact Source ID required');
        // Only the unroutable quarantine still keeps the worker unhealthy; once its application
        // routes again it is delivered and health recovers.
        const healthy = () => runtime.runPromise(InspectionHealth.use((health) => health.check()));
        expect(await healthy()).toBe(false);
        expect(received.map((notice) => notice.subject)).not.toContain(
          'asset.inspection.source_unroutable'
        );
        await pool.query(
          `UPDATE source_inspections SET application_id = 'wallpaper'
         WHERE source_id = 'source_unroutable'`
        );
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(3);
        expect(received[2]?.subject).toBe('asset.inspection.source_unroutable');
        await expect.poll(healthy, { timeout: 5000 }).toBe(true);
      }
    );
  }
);
