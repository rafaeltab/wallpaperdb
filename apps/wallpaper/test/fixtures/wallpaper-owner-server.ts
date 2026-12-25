import { once } from 'node:events';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer } from 'effect';
import Fastify from 'fastify';
import { connect } from 'nats';
import { Pool } from 'pg';
import { workflowPostgresLayer } from '../../src/adapters/workflow/index.js';
import {
  Creation,
  CreatorAuthentication,
  WorkflowDelivery,
  WorkflowHealth,
} from '../../src/capabilities/creation/index.js';
import { registerCreationHttp } from '../../src/http/index.js';
import { deletionRuntime } from '../contracts/deletion-store.js';

// Runs Wallpaper's capabilities, PostgreSQL and backfill route for another application's tests.
// The fixture plays Asset, and sends the public events from the real outbox itself.
const databaseUrl = process.env.WALLPAPER_OWNER_DATABASE_URL;
const natsUrl = process.env.WALLPAPER_OWNER_NATS_URL;
const token = process.env.WALLPAPER_OWNER_BACKFILL_TOKEN;
if (!databaseUrl || !natsUrl || !token) throw new Error('Missing Wallpaper owner fixture settings');
const pool = new Pool({ connectionString: databaseUrl });
try {
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
} finally {
  await pool.end();
}
const wallpapers = deletionRuntime(
  workflowPostgresLayer({ databaseUrl, maxAttempts: 3, retryDelayMs: 0, leaseMs: 60_000 })
);
const broker = await connect({ servers: natsUrl });
const subjects = new Map([
  ['publication', 'wallpaper.published'],
  ['deletion', 'wallpaper.deleted'],
]);
async function sendEvents() {
  for (;;) {
    const messages = await wallpapers.runtime.runPromise(WorkflowDelivery.use((d) => d.claim()));
    if (messages.length === 0) return;
    for (const message of messages) {
      const subject = subjects.get(message.destination);
      if (subject) await broker.jetstream().publish(subject, JSON.stringify(message.event));
      await wallpapers.runtime.runPromise(WorkflowDelivery.use((d) => d.complete(message)));
    }
  }
}
const app = Fastify();
try {
  await registerCreationHttp(
    app,
    Layer.mergeAll(
      Layer.succeed(Creation, await wallpapers.runtime.runPromise(Creation)),
      Layer.succeed(WorkflowHealth, { check: () => Effect.succeed(true) }),
      Layer.succeed(CreatorAuthentication, { verify: () => Effect.succeed(null) })
    ),
    { gatewayBackfill: { token } }
  );
  app.post<{ Body: { contributorId: string; count: number } }>(
    '/test/publish',
    async ({ body: { contributorId, count } }) => {
      const ids = new Set<string>();
      for (let index = 0; index < count; index++)
        ids.add((await wallpapers.publish(contributorId, crypto.randomUUID())).id);
      await sendEvents();
      const published = await wallpapers.creation((c) =>
        c.listPublished({ after: undefined, limit: 1000 })
      );
      return published.filter(({ wallpaperId }) => ids.has(wallpaperId));
    }
  );
  app.post<{ Body: { wallpaperId: string } }>('/test/delete', async ({ body }) => {
    const outcome = await wallpapers.deletion((d) => d.deleteWallpaper(body.wallpaperId));
    await sendEvents();
    return { outcome };
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  process.stdout.write(`OWNER_FIXTURE ${JSON.stringify({ url })}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await app.close();
  await wallpapers.close();
  await broker.close();
}
