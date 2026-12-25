import { once } from 'node:events';
import { ManagedRuntime } from 'effect';
import Fastify from 'fastify';
import { connect } from 'nats';
import {
  announcedCapabilitiesPostgresLayer,
} from '../../src/adapters/announcements/index.js';
import { encodeCapabilities } from '../../src/adapters/capability-message/index.js';
import { registerWallpaperAssetBackfill } from '../../src/http/backfill.js';
import { migrateAsset, openPool } from '../helpers/postgres.js';
import { announcingAssets } from './announcements.js';
import { activateAs } from './authority.js';

// Runs Asset's stores, PostgreSQL and backfill route for another application's tests. The fixture
// accepts Sources under given Asset IDs, and sends the announcements from the real outbox itself.
const databaseUrl = process.env.ASSET_OWNER_DATABASE_URL;
const natsUrl = process.env.ASSET_OWNER_NATS_URL;
const token = process.env.ASSET_OWNER_BACKFILL_TOKEN;
if (!databaseUrl || !natsUrl || !token) throw new Error('Missing Asset owner fixture settings');
const { pool, close: closePool } = openPool(databaseUrl);
await migrateAsset(pool);
await activateAs({ getConnectionUri: () => databaseUrl }, 'revision-1');
const assets = await announcingAssets(pool, databaseUrl);
const announced = ManagedRuntime.make(announcedCapabilitiesPostgresLayer({ databaseUrl }));
const broker = await connect({ servers: natsUrl });

async function sendAnnouncements() {
  for (;;) {
    const waiting = await assets.runtime.runPromise(assets.outbox.pending(100));
    if (waiting.length === 0) return;
    for (const announcement of waiting) {
      const message = encodeCapabilities(announcement, 'ASSET');
      if (message.kind === 'unpublishable') throw new Error('Expected a publishable snapshot');
      await broker.jetstream().publish('asset.capabilities', message.data);
      await assets.runtime.runPromise(assets.outbox.published(announcement.id));
    }
  }
}
const app = Fastify();
try {
  registerWallpaperAssetBackfill(
    app,
    { run: (effect, signal) => announced.runPromise(effect, { signal }) },
    token
  );
  app.post<{ Body: { assetIds: string[] } }>('/test/accept', async ({ body }) => {
    for (const assetId of body.assetIds) {
      await assets.create(assetId);
      await assets.sources.accept(assetId, `first ${assetId}`, { operation: 'add' }, '0');
    }
    await sendAnnouncements();
    return {};
  });
  app.post('/test/inspect', async () => {
    await assets.inspect();
    await sendAnnouncements();
    return {};
  });
  app.post<{ Body: { assetId: string } }>('/test/delete', async ({ body }) => {
    await assets.delete(body.assetId);
    await sendAnnouncements();
    return {};
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  process.stdout.write(`OWNER_FIXTURE ${JSON.stringify({ url })}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await app.close();
  await announced.dispose();
  await assets.close();
  await broker.close();
  await closePool();
}
