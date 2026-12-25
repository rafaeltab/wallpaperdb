import { connect } from 'nats';
import { expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { LifecycleStore } from '../src/capabilities/lifecycle/index.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import { serviceCompositionTests } from './helpers/tags.js';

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
        const app = await createApp({
          nodeEnv: 'test',
          port: 0,
          maxResizeWidth: 7680,
          maxResizeHeight: 4320,
          databaseUrl: postgres.getConnectionUri(),
          s3Endpoint: 'http://127.0.0.1:1',
          s3Region: 'us-east-1',
          s3Bucket: 'wallpapers',
          profilePictureBucket: 'profile-pictures',
          s3AccessKeyId: 'unused',
          s3SecretAccessKey: 'unused',
          natsUrl: url,
          natsStream: 'WALLPAPER',
          assetStream: 'ASSET',
          otelServiceName: 'capability-composition',
          authority: {
            ...authority,
            operatorNotification: {
              ...authority.operatorNotification,
              url: `http://127.0.0.1:${address.port}/events`,
            },
          },
        });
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
