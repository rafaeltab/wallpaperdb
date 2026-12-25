import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Layer, ManagedRuntime } from 'effect';
import { connect } from 'nats';
import { expect, it } from 'vitest';
import { runOperator } from '../scripts/operator.js';
import {
  AnnouncementAlertHealth,
  announcementAlertsLayer,
  announcementPostgresLayer,
} from '../src/adapters/announcements/index.js';
import {
  OperatorNotificationHealth,
  operatorWebhookLayer,
} from '../src/adapters/commands/index.js';
import {
  CapabilityPublisherHealth,
  capabilityPublisherLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { announcementContext } from './fixtures/announcements.js';
import { withCleanupOperationsFixture } from './fixtures/cleanup-operations.js';
import { serviceCompositionTests } from './helpers/tags.js';

const terminal = (assetId: string) => ({
  assetId,
  revision: '2',
  terminal: true,
  nativeCoverage: [],
  limits: [],
  capabilities: [],
});

it(
  'keeps an oversized announcement for the operator, who recovers it unchanged',
  serviceCompositionTests,
  async () => {
    const received: Record<string, unknown>[] = [];
    await withCleanupOperationsFixture(
      async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        received.push(JSON.parse(Buffer.concat(chunks).toString()));
        response.writeHead(200).end();
      },
      async ({ address, authority, raw, directory, postgres, pool, url, ownWorker }) => {
        const legacy = await connect({ servers: url });
        ownWorker(() => legacy.close());
        const manager = await legacy.jetstreamManager();
        await manager.streams.add({
          name: 'ASSET',
          subjects: ['asset.capabilities'],
          max_msg_size: 512,
        });
        const insert = async (assetId: string, applicationId: string, snapshot: unknown) => {
          const id = `capabilities_${randomUUID()}`;
          await pool.query(
            `INSERT INTO capability_announcements (id, asset_id, application_id, revision, snapshot, context)
             VALUES ($1, $2, $3, '2', $4, $5)`,
            [id, assetId, applicationId, JSON.stringify(snapshot), announcementContext]
          );
          return id;
        };
        const refused = await insert('asset_refused', 'wallpaper', terminal('asset_refused'));
        // No longer matches its own contract, so it can never be published.
        const invalid = await insert('asset_invalid', 'user', {
          ...terminal('asset_invalid'),
          limits: 'unknown',
        });
        const outbox = announcementPostgresLayer({ databaseUrl: postgres.getConnectionUri() });
        const events = { url, stream: 'ASSET', serviceName: 'capability-test', outboxPollMs: 5 };
        const commandOptions = {
          url,
          credential: authority.broker.service,
          applications: authority.applications,
          ...authority.delivery,
        };
        const runtime = ManagedRuntime.make(
          Layer.mergeAll(
            capabilityPublisherLayer(events).pipe(
              Layer.provide(Layer.merge(natsEventsLayer(events), outbox))
            ),
            announcementAlertsLayer(commandOptions).pipe(Layer.provide(outbox)),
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
        await runtime.runPromise(OperatorNotificationHealth);
        await expect.poll(() => received.length, { timeout: 5000 }).toBe(2);
        const notice = (id: string) =>
          received.filter(({ subject }) => subject === `asset.capabilities.${id}`);
        expect(notice(refused)).toEqual([
          expect.objectContaining({
            kind: 'capability-announcement-quarantine',
            applicationId: 'wallpaper',
            reason: 'invalid',
            context: expect.objectContaining({
              occurrence: announcementContext.occurrence,
              correlationId: announcementContext.correlationId,
            }),
          }),
        ]);
        expect(notice(invalid)).toMatchObject([{ applicationId: 'user' }]);
        // A quarantine is the operator's work, so it leaves publication healthy.
        const healthy = async () => [
          await runtime.runPromise(CapabilityPublisherHealth.use((health) => health.check())),
          await runtime.runPromise(AnnouncementAlertHealth.use((health) => health.check())),
        ];
        await expect.poll(healthy).toEqual([true, true]);
        expect((await manager.streams.info('ASSET')).state.messages).toBe(0);

        await manager.streams.update('ASSET', { max_msg_size: 65536 });
        const path = join(directory, 'authority.json');
        await writeFile(path, JSON.stringify(raw), { mode: 0o600 });
        process.env.DATABASE_URL = postgres.getConnectionUri();
        const recover = (id: string) =>
          runOperator(['recover-capabilities', '--id', id, '--authority-file', path]);
        expect(await recover(refused)).toEqual({ recovered: true });
        await expect
          .poll(async () => (await manager.streams.info('ASSET')).state.messages, { timeout: 5000 })
          .toBe(1);
        const message = await manager.streams.getMessage('ASSET', {
          last_by_subj: 'asset.capabilities',
        });
        expect(message.json()).toMatchObject({ id: refused, data: terminal('asset_refused') });
        expect(await recover(refused)).toEqual({ recovered: false });
        // Still invalid, so its recovery quarantines it again under a new notice.
        expect(await recover(invalid)).toEqual({ recovered: true });
        await expect.poll(() => notice(invalid).length, { timeout: 5000 }).toBe(2);
        await expect(recover('capabilities_guess')).rejects.toThrow(
          'exact capability announcement ID required'
        );
        // Invalidation announces too, so it needs to know which outputs the service delivers.
        const invalidate = () =>
          runOperator([
            'recover-inspection',
            '--invalidate',
            '--id',
            'source_unknown',
            '--authority-file',
            path,
          ]);
        const configured = process.env.ASSET_HDR_TOOLCHAIN_DIR;
        try {
          delete process.env.ASSET_HDR_TOOLCHAIN_DIR;
          await expect(invalidate()).rejects.toThrow('set ASSET_HDR_TOOLCHAIN_DIR');
          process.env.ASSET_HDR_TOOLCHAIN_DIR = directory;
          await expect(invalidate()).rejects.toThrow('set ASSET_HDR_TOOLCHAIN_DIR');
          process.env.ASSET_HDR_TOOLCHAIN_DIR = '';
          expect(await invalidate()).toEqual({ recovered: false });
        } finally {
          if (configured === undefined) delete process.env.ASSET_HDR_TOOLCHAIN_DIR;
          else process.env.ASSET_HDR_TOOLCHAIN_DIR = configured;
        }
        // An alert whose application is gone stays durable and visible in health.
        await pool.query(
          `UPDATE capability_announcements SET application_id = 'retired', notified_at = NULL WHERE id = $1`,
          [invalid]
        );
        await expect.poll(healthy).toEqual([true, false]);
      }
    );
  }
);
