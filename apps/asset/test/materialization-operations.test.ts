import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  MaterializationHealth,
  materializationPostgresLayer,
  materializationWorkerLayer,
} from '../src/adapters/materialization/index.js';
import {
  operatorWebhookLayer,
  OperatorNotificationHealth,
} from '../src/adapters/commands/index.js';
import { makeMaterializationLayer } from '../src/capabilities/materialization/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import {
  MaterializedBytes,
  MaterializedRecords,
  SourceFailure,
  SourceStore,
  type SourceStorePort,
} from '../src/capabilities/sources/index.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import {
  controlledMaterializedBytes,
  unusedRenditionProcessorLayer,
} from './fixtures/controlled-sources.js';
import { serviceCompositionTests } from './helpers/tags.js';

it(
  'routes exhausted materialization to the authenticated operator inbox and stops retrying',
  serviceCompositionTests,
  async () => {
    const received: {
      kind: string;
      applicationId: string;
      subject: string;
      reason: string;
      recovery?: string;
      context?: {
        occurrence: { source: string; id: string };
        correlationId?: string;
        traceparent?: string;
        tracestate?: string;
      };
    }[] = [];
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
      async ({ address, authority, pool, url, options, lifecycle, sources, ownWorker }) => {
        const created = await lifecycle.runPromise(
          LifecycleStore.use((store) =>
            store.accept({
              revision: authority.identity,
              applicationId: 'wallpaper',
              canonical: 'materialization-notice',
              correlation: { commandId: 'materialization-notice', applicationReference: '' },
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
        const assetId = created.assetId;
        const traceContext = {
          occurrence: { source: 'https://test/wallpaper', id: 'accept-source' },
          correlationId: 'corr-materialization-notice',
          traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
          tracestate: 'vendor=value',
        };
        const accepted = await sources.runPromise(SourceStore);
        await Effect.runPromise(
          accepted.transact(assetId, null, (state) => {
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
            state.defaultSourceId = 'source_notice';
            return { state, result: undefined, cleanupContext: traceContext };
          })
        );
        let reads = 0;
        const outage: SourceStorePort = {
          ...accepted,
          transact: () =>
            Effect.suspend(() => {
              reads++;
              return Effect.fail(
                new SourceFailure({ operation: 'fixture-outage', cause: 'controlled outage' })
              );
            }),
        };
        const persistence = materializationPostgresLayer(options);
        const capability = makeMaterializationLayer(authority.materialization).pipe(
          Layer.provide(
            Layer.mergeAll(
              persistence,
              unusedRenditionProcessorLayer,
              Layer.succeed(SourceStore, outage),
              Layer.succeed(MaterializedBytes, controlledMaterializedBytes()),
              Layer.succeed(MaterializedRecords, { record: () => Effect.die('unused') })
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
            materializationWorkerLayer(commandOptions).pipe(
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
        await runtime.runPromise(MaterializationHealth);
        await runtime.runPromise(OperatorNotificationHealth);
        await expect.poll(() => received.length, { timeout: 10000 }).toBe(1);
        expect(received[0]).toMatchObject({
          kind: 'materialization-quarantine',
          applicationId: 'wallpaper',
          subject: `asset.materialization.${assetId}`,
          reason: 'exhausted',
          recovery: 'new-scoped-plan',
          context: traceContext,
        });
        expect(reads).toBe(authority.delivery.maxAttempts);
        const { rows } = await pool.query(
          'SELECT status FROM materialization_jobs WHERE asset_id = $1',
          [assetId]
        );
        expect(rows).toEqual([{ status: 'quarantined' }]);
      }
    );
  }
);
