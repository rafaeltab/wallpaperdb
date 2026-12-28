import { once } from 'node:events';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect } from 'effect';
// biome-ignore lint/plugin/no-raw-test-pool: This process owns no container, and its parent stops PostgreSQL only after it exits.
import { Pool } from 'pg';
import { createApp } from '../../src/app.js';
import { profilePolicy } from '../helpers/profiles.js';

// Runs the whole User application for another application's tests. Only Clerk is controlled.
const databaseUrl = process.env.PROFILE_OWNER_DATABASE_URL;
const natsUrl = process.env.PROFILE_OWNER_NATS_URL;
const gatewayBackfillServiceToken = process.env.PROFILE_OWNER_BACKFILL_TOKEN;
if (!databaseUrl || !natsUrl || !gatewayBackfillServiceToken)
  throw new Error('Missing Profile owner fixture settings');
const pool = new Pool({ connectionString: databaseUrl });
try {
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
} finally {
  await pool.end();
}
const app = await createApp(
  {
    ...profilePolicy,
    port: 0,
    nodeEnv: 'test',
    databaseUrl,
    natsUrl,
    natsStream: 'WALLPAPER',
    otelServiceName: 'user-profile-owner-fixture',
    profilePictureImportTimeoutMs: 10_000,
    profilePictureImportHosts: ['img.clerk.com'],
    gatewayBackfillServiceToken,
  },
  {
    identities: {
      getIdentity: (profileId) =>
        Effect.succeed({ displayName: `Name of ${profileId}`, firstName: null, lastName: null }),
    },
    identityDeletion: { delete: () => Effect.void },
    erasureLedger: { record: () => Effect.void },
  }
);
try {
  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  process.stdout.write(`OWNER_FIXTURE ${JSON.stringify({ url })}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
} finally {
  await app.close();
}
