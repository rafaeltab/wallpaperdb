import { Effect, ManagedRuntime } from 'effect';
import { connect } from 'nats';
import { expect, it } from 'vitest';
import { describeSupport } from '../src/adapters/announcement-rows/index.js';
import { inspectionPostgresLayer } from '../src/adapters/inspection/index.js';
import { activateLifecycle } from '../src/adapters/lifecycle/index.js';
import { createApp } from '../src/app.js';
import { type Authority, parseAuthority } from '../src/authority.js';
import { InspectionStore } from '../src/capabilities/inspection/index.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import { serviceCompositionTests } from './helpers/tags.js';

/** The complete service without object storage, which no capability announcement needs. */
const startService = (
  authority: Authority,
  databaseUrl: string,
  natsUrl: string,
  capabilityCode?: string
) =>
  createApp({
    nodeEnv: 'test',
    port: 0,
    maxResizeWidth: 7680,
    maxResizeHeight: 4320,
    databaseUrl,
    s3Endpoint: 'http://127.0.0.1:1',
    s3Region: 'us-east-1',
    s3Bucket: 'wallpapers',
    profilePictureBucket: 'profile-pictures',
    s3AccessKeyId: 'unused',
    s3SecretAccessKey: 'unused',
    natsUrl,
    natsStream: 'WALLPAPER',
    assetStream: 'ASSET',
    otelServiceName: 'capability-composition',
    capabilityCode,
    authority,
  });

it(
  'publishes capabilities and reports unpublishable ones from the running service',
  serviceCompositionTests,
  async () => {
    const notices: unknown[] = [];
    await withCleanupOperationsFixture(
      async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        notices.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200).end();
      },
      async ({ address, authority, lifecycle, postgres, pool, url, ownWorker }) => {
        const legacy = await connect({ servers: url });
        ownWorker(() => legacy.close());
        const manager = await legacy.jetstreamManager();
        for (const name of ['WALLPAPER', 'PROFILE', 'ASSET'])
          await manager.streams.add({ name, subjects: [`${name.toLowerCase()}.>`] });
        const app = await startService(
          {
            ...authority,
            operatorNotification: {
              ...authority.operatorNotification,
              url: `http://127.0.0.1:${address.port}/events`,
            },
          },
          postgres.getConnectionUri(),
          url
        );
        ownWorker(() => app.close());
        const accept = (
          commandId: string,
          decision: Parameters<LifecycleStore['Service']['accept']>[0]['decision']
        ) =>
          lifecycle.runPromise(
            LifecycleStore.use((store) =>
              store.accept({
                revision: authority.identity,
                applicationId: 'wallpaper',
                canonical: commandId,
                correlation: { commandId, applicationReference: '' },
                decision,
                context: { occurrence: { source: 'https://test/wallpaper', id: commandId } },
              })
            )
          );
        const created = await accept('create', {
          kind: 'create',
          assetType: 'wallpaper',
          owner: { namespace: 'clerk-test', subject: 'owner' },
        });
        if (created.outcome !== 'created') throw new Error('Expected Asset');
        await accept('delete', {
          kind: 'delete',
          assetId: created.assetId,
          evidenceRetentionMsByType: { wallpaper: 60000 },
        });
        await expect
          .poll(async () => (await manager.streams.info('ASSET')).state.messages, {
            timeout: 10000,
          })
          .toBe(1);
        const message = await manager.streams.getMessage('ASSET', {
          last_by_subj: 'asset.capabilities',
        });
        expect(message.json()).toMatchObject({
          causationid: 'delete',
          data: { assetId: created.assetId, terminal: true },
        });
        await pool.query(
          `INSERT INTO capability_announcements (id, asset_id, application_id, revision, snapshot)
           VALUES ('capabilities_broken', 'asset_broken', 'wallpaper', '1', '{}')`
        );
        await expect
          .poll(() => notices, { timeout: 10000 })
          .toMatchObject([
            {
              kind: 'capability-announcement-quarantine',
              subject: 'asset.capabilities.capabilities_broken',
            },
          ]);
      }
    );
  }
);

it(
  'announces existing Assets again after a restart with activated limits',
  serviceCompositionTests,
  async () => {
    await withCleanupOperationsFixture(
      (_request, response) => void response.writeHead(200).end(),
      async ({
        address,
        raw,
        options,
        authority,
        lifecycle,
        sources,
        postgres,
        pool,
        url,
        ownWorker,
      }) => {
        const operatorNotification = {
          ...authority.operatorNotification,
          url: `http://127.0.0.1:${address.port}/events`,
        };
        const legacy = await connect({ servers: url });
        ownWorker(() => legacy.close());
        const manager = await legacy.jetstreamManager();
        for (const name of ['WALLPAPER', 'PROFILE', 'ASSET'])
          await manager.streams.add({ name, subjects: [`${name.toLowerCase()}.>`] });
        const created = await lifecycle.runPromise(
          LifecycleStore.use((store) =>
            store.accept({
              revision: authority.identity,
              applicationId: 'wallpaper',
              canonical: 'create',
              correlation: { commandId: 'create', applicationReference: '' },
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
        const { assetId } = created;
        await sources.runPromise(
          SourceStore.use((store) =>
            store.transact(assetId, null, (state) => {
              if (!state) throw new Error('Expected Asset');
              state.sources.push({
                sourceId: `source_${assetId}`,
                layout: 'asset-layout-1',
                facts: {
                  model: 'sdr-png',
                  mimeType: 'image/png',
                  width: 1920,
                  height: 1080,
                  byteLength: 10,
                  digest: 'c'.repeat(64),
                },
              });
              state.defaultSourceId = `source_${assetId}`;
              state.sourceSetRevision = '1';
              state.deliveryRevision = '1';
              return { state, result: null };
            })
          )
        );
        const inspection = ManagedRuntime.make(inspectionPostgresLayer(options));
        ownWorker(() => inspection.dispose());
        await inspection.runPromise(
          InspectionStore.use((store) =>
            store.claim(1).pipe(
              Effect.flatMap(([work]) =>
                work
                  ? store.completed(work, {
                      kind: 'inspected',
                      facts: {
                        range: 'sdr',
                        gamut: 'srgb',
                        depth: { kind: 'single', bits: 8 },
                        alpha: 'opaque',
                      },
                    })
                  : Effect.die('Expected inspection work')
              )
            )
          )
        );
        const announced = async () => {
          const { state } = await manager.streams.info('ASSET');
          const messages = [];
          for (let seq = 1; seq <= state.last_seq; seq++)
            messages.push(
              (await manager.streams.getMessage('ASSET', { seq })).json<{ data: unknown }>()
            );
          return messages.map(({ data }) => data);
        };
        const first = await startService(
          { ...authority, operatorNotification },
          postgres.getConnectionUri(),
          url
        );
        await expect.poll(async () => (await announced()).length, { timeout: 10000 }).toBe(2);
        await first.close();

        const limited = parseAuthority({
          ...raw,
          operatorNotification,
          renditionProcessing: { maxWidth: 5120 },
        });
        await Effect.runPromise(activateLifecycle(postgres.getConnectionUri(), limited));
        const second = await startService(limited, postgres.getConnectionUri(), url, 'other-code');
        ownWorker(() => second.close());
        await expect.poll(async () => (await announced()).length, { timeout: 10000 }).toBe(3);
        const read = await second.inject({ url: `/assets/${assetId}/capabilities` });
        expect(read.json()).toMatchObject({ revision: '3', limits: [{ maxWidth: 5120 }] });
        expect((await announced()).at(-1)).toEqual(read.json());
        const { revision } = await Effect.runPromise(
          describeSupport({
            renditionLimits: limited.renditionProcessing,
            capabilityCode: 'other-code',
          })
        );
        const support = await pool.query('SELECT revision FROM capability_support');
        expect(support.rows).toEqual([{ revision }]);
      }
    );
  }
);
