import { once } from 'node:events';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';
import { connect } from 'nats';
// biome-ignore lint/plugin/no-raw-test-pool: This process owns no container, and its parent stops PostgreSQL only after it exits.
import { Pool } from 'pg';
import { contributorErasureLayer } from '../../src/adapters/contributor-erasure/index.js';
import { workflowPostgresLayer } from '../../src/adapters/workflow/index.js';
import {
  Creation,
  CreatorAuthentication,
  WorkflowDelivery,
  WorkflowHealth,
} from '../../src/capabilities/creation/index.js';
import { Deletion, DeletionStore, ErasureHealth } from '../../src/capabilities/deletion/index.js';
import { registerCreationHttp } from '../../src/http/index.js';
import { deletionRuntime } from '../contracts/deletion-store.js';
import {
  contributorErasureCredential,
  provisionContributorErasure,
} from './contributor-erasure-broker.js';

// Runs Wallpaper's capabilities, PostgreSQL, backfill route and contributor erasure for another
// application's tests.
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
await provisionContributorErasure(natsUrl);
const erasure = ManagedRuntime.make(
  contributorErasureLayer({
    natsUrl,
    contributorErasure: { credential: contributorErasureCredential },
    maxAttempts: 3,
    retryDelayMs: 10,
    pollMs: 10,
    shutdownTimeoutMs: 1000,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Deletion, await wallpapers.runtime.runPromise(Deletion)),
        Layer.succeed(DeletionStore, await wallpapers.runtime.runPromise(DeletionStore)),
        Layer.succeed(WorkflowDelivery, await wallpapers.runtime.runPromise(WorkflowDelivery))
      )
    )
  )
);
await erasure.runPromise(ErasureHealth);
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
  app.post('/test/send-events', async () => {
    await sendEvents();
    return {};
  });
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  process.stdout.write(`OWNER_FIXTURE ${JSON.stringify({ url })}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await app.close();
  await erasure.dispose();
  await wallpapers.close();
  await broker.close();
}
