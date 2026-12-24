import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Layer, ManagedRuntime } from 'effect';
import type { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { cleanupPostgresLayer } from '../src/adapters/cleanup/index.js';
import { lifecyclePostgresLayer } from '../src/adapters/lifecycle/index.js';
import { sourcePostgresLayer } from '../src/adapters/sources/index.js';
import { CleanupStore } from '../src/capabilities/cleanup/index.js';
import {
  type Acceptance,
  LifecycleStore,
  ResultOutbox,
} from '../src/capabilities/lifecycle/index.js';
import { SourceStore } from '../src/capabilities/sources/index.js';
import { commandExpiryContract } from './contracts/command-expiry.js';
import { activateAs } from './fixtures/authority.js';
import { claimAt } from './fixtures/cleanup.js';
import { migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const revision = 'deleted-owner-1';
const evidenceMs = 1000;
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
const storesOf = (databaseUrl: string) => {
  const options = { databaseUrl, maxAttempts: 2, retryDelayMs: 1, leaseMs: 1000 };
  return ManagedRuntime.make(
    Layer.mergeAll(
      lifecyclePostgresLayer({ ...options, revision }),
      sourcePostgresLayer(options),
      cleanupPostgresLayer(options)
    )
  );
};
let stores: ReturnType<typeof storesOf>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(container, revision);
  stores = storesOf(container.getConnectionUri());
});
afterAll(async () => {
  await stores?.dispose();
  await closePool?.();
  await container?.stop();
});

const create = (commandId: string, ownerSubject: string): Acceptance => ({
  revision,
  applicationId: 'wallpaper',
  canonical: JSON.stringify(['create', commandId, 'reference', 'wallpaper']),
  ownerSubject,
  correlation: { commandId, applicationReference: 'reference' },
  decision: {
    kind: 'create',
    assetType: 'wallpaper',
    owner: { namespace: 'clerk', subject: ownerSubject },
  },
  context: { occurrence: { source: 'https://test/wallpaper', id: commandId } },
});
const remove = (commandId: string, assetId: string): Acceptance => ({
  revision,
  applicationId: 'wallpaper',
  canonical: JSON.stringify(['delete', commandId, 'reference', assetId]),
  correlation: { commandId, applicationReference: 'reference' },
  decision: {
    kind: 'delete',
    assetId,
    evidenceRetentionMsByType: { wallpaper: evidenceMs },
  },
  context: { occurrence: { source: 'https://test/wallpaper', id: commandId } },
});
const accept = (input: Acceptance) =>
  stores.runPromise(LifecycleStore.use((store) => store.accept(input)));

/** Every row that mentions `text`, by table, so a copy nobody thought of fails the test. */
async function mentions(database: Pool, text: string) {
  const { rows: tables } = await database.query<{ name: string }>(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name"
  );
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const { rows } = await database.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "${name}" AS entry WHERE strpos(to_jsonb(entry)::text, $1) > 0`,
      [text]
    );
    if (rows[0]?.count) found[name] = rows[0].count;
  }
  return found;
}

const giveSource = (assetId: string, sourceId: string) =>
  stores.runPromise(
    SourceStore.use((store) =>
      store.transact(assetId, null, (state) => {
        if (!state) throw new Error('Expected Asset');
        state.sources = [
          {
            sourceId,
            layout: 'asset-layout-1',
            facts: {
              digest: 'a'.repeat(64),
              byteLength: 4,
              mimeType: 'image/png',
              model: 'sdr-png',
              width: 2,
              height: 2,
            },
          },
        ];
        return { state, result: undefined };
      })
    )
  );

it(
  'keeps a deleted Asset’s owner only on unreclaimed cleanup, and nowhere once its bytes are reclaimed',
  drivenAdapterIntegrationTests,
  async () => {
    const created = await accept(create('scrub-create', 'user_scrubbed'));
    if (created.outcome !== 'created') throw new Error('Expected Asset');
    await giveSource(created.assetId, 'scrub-source');
    expect(await mentions(pool, 'user_scrubbed')).toEqual({
      asset_commands: 1,
      asset_source_state: 1,
      owned_assets: 1,
    });

    await accept(remove('scrub-delete', created.assetId));
    expect(await mentions(pool, 'user_scrubbed')).toEqual({ source_cleanup: 1 });

    const work = await stores.runPromise(claimAt(Date.now() + evidenceMs + 1));
    expect(work.map(({ target }) => target)).toEqual([
      { kind: 'source', assetId: created.assetId, sourceId: 'scrub-source' },
    ]);
    expect(await mentions(pool, 'user_scrubbed')).toEqual({ source_cleanup: 1 });
    for (const item of work)
      await stores.runPromise(CleanupStore.use((store) => store.completed(item)));
    expect(await mentions(pool, 'user_scrubbed')).toEqual({});

    expect(await accept(create('scrub-create', 'user_scrubbed'))).toEqual(created);
    expect(await mentions(pool, 'user_scrubbed')).toEqual({});
    expect(await accept(remove('scrub-again', created.assetId))).toMatchObject({
      outcome: 'already-deleted',
    });
    expect(
      (
        await pool.query(
          'SELECT deleted_at IS NOT NULL AS deleted, owner_subject FROM owned_assets WHERE id = $1',
          [created.assetId]
        )
      ).rows
    ).toEqual([{ deleted: true, owner_subject: null }]);
  }
);

it(
  'keeps another Asset of the same owner intact when one is deleted',
  drivenAdapterIntegrationTests,
  async () => {
    const [first, second] = [
      await accept(create('kept-first', 'user_kept')),
      await accept(create('kept-second', 'user_kept')),
    ];
    if (first.outcome !== 'created' || second.outcome !== 'created')
      throw new Error('Expected Assets');
    await accept(remove('kept-delete', first.assetId));
    expect(await mentions(pool, 'user_kept')).toEqual({ asset_commands: 1, owned_assets: 1 });
    expect(
      await stores.runPromise(LifecycleStore.use((store) => store.find(second.assetId)))
    ).toMatchObject({ owner: { namespace: 'clerk', subject: 'user_kept' } });
  }
);

it(
  'forgets a rejected creation’s owner when the command expires',
  drivenAdapterIntegrationTests,
  async () => {
    expect(
      await accept({
        ...create('rejected-create', 'user_rejected'),
        decision: { kind: 'reject', reason: 'unsupported-type' },
      })
    ).toMatchObject({ outcome: 'rejected', assetId: null });
    expect(await mentions(pool, 'user_rejected')).toEqual({ asset_commands: 1 });
    await stores.runPromise(
      CleanupStore.use((store) => store.expireCommands(new Date(Date.now() + 60_000), 100))
    );
    expect(await mentions(pool, 'user_rejected')).toEqual({});
  }
);

it(
  'publishes the conflict when one occurrence is reused for another owner',
  drivenAdapterIntegrationTests,
  async () => {
    await accept(create('reused-occurrence', 'user_first'));
    await accept(create('reused-occurrence', 'user_second'));
    const results = await stores.runPromise(ResultOutbox.use((outbox) => outbox.claim(100)));
    expect(
      results
        .filter(({ result }) => result.commandId === 'reused-occurrence')
        .map(({ result }) => result.outcome)
        .sort()
    ).toEqual(['created', 'rejected']);
  }
);

commandExpiryContract(drivenAdapterIntegrationTests, async () => {
  await pool.query('TRUNCATE asset_commands');
  return {
    port: await stores.runPromise(CleanupStore),
    record: async (id, completedAt) => {
      await pool.query(
        `INSERT INTO asset_commands (application_id, command_id, canonical, result, completed_at) VALUES ('wallpaper', $1, '', '{}', $2)`,
        [id, completedAt]
      );
    },
    remaining: async () =>
      (
        await pool.query<{ command_id: string }>(
          'SELECT command_id FROM asset_commands ORDER BY completed_at'
        )
      ).rows.map((row) => row.command_id),
    close: async () => {},
  };
});

it(
  'removes the owner from Assets deleted before the upgrade while their commands still replay',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'asset-deleted-owner-'));
    await pool.query('CREATE DATABASE deleted_owner_upgrade');
    const uri = new URL(container.getConnectionUri());
    uri.pathname = '/deleted_owner_upgrade';
    const { pool: upgrade, close } = openPool(uri.toString());
    const upgraded: { stores?: ReturnType<typeof storesOf> } = {};
    try {
      await cp('./drizzle', directory, { recursive: true });
      const journalPath = join(directory, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      const added = journal.entries.findIndex((entry: { tag: string }) =>
        entry.tag.endsWith('_forget-deleted-owners')
      );
      expect(added).toBeGreaterThan(0);
      journal.entries = journal.entries.slice(0, added);
      await writeFile(journalPath, JSON.stringify(journal));
      await migrateAsset(upgrade, directory);

      // A quote, a backslash and a bracket prove that the old canonical text is split correctly.
      const live = 'user_live","\\]';
      const seedAsset = async (id: string, owner: string, deletedAt: string | null) => {
        await upgrade.query(
          `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject, deleted_at) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', $2, $3)`,
          [id, owner, deletedAt]
        );
        await upgrade.query('INSERT INTO asset_source_state (asset_id, state) VALUES ($1, $2)', [
          id,
          { asset: { id, owner: { namespace: 'clerk', subject: owner } }, sources: [] },
        ]);
      };
      const seedCommand = async (
        commandId: string,
        canonical: readonly string[],
        result: object,
        occurredAt = '2030-01-01T00:00:00.000Z'
      ) => {
        await upgrade.query(
          `INSERT INTO asset_commands (application_id, command_id, canonical, result) VALUES ('wallpaper', $1, $2, $3)`,
          [commandId, JSON.stringify(canonical), result]
        );
        await upgrade.query(
          `INSERT INTO asset_result_outbox (id, context, application_id, command_id, payload_digest, result, occurred_at) VALUES ($1, '{}', 'wallpaper', $1, '', $2, $3)`,
          [commandId, result, occurredAt]
        );
      };
      const outcome = (commandId: string, rest: object) => ({
        commandId,
        applicationReference: 'reference',
        ...rest,
      });
      await seedAsset('asset_live', live, null);
      await seedAsset('asset_gone', 'user_gone', '2030-01-01T00:00:00Z');
      await upgrade.query(
        `INSERT INTO source_cleanup (id, asset_id, application_id, target, status) VALUES
          ('source:pending', 'asset_gone', 'wallpaper', '{}', 'pending'),
          ('source:done', 'asset_gone', 'wallpaper', '{}', 'completed'),
          ('source:live', 'asset_live', 'wallpaper', '{}', 'pending')`
      );
      const created = {
        live: outcome('create-live', { outcome: 'created', assetId: 'asset_live' }),
        gone: outcome('create-gone', { outcome: 'created', assetId: 'asset_gone' }),
      };
      await seedCommand(
        'create-live',
        ['create', 'create-live', 'reference', 'wallpaper', live],
        created.live
      );
      await seedCommand(
        'create-gone',
        ['create', 'create-gone', 'reference', 'wallpaper', 'user_gone'],
        created.gone,
        '2029-12-01T00:00:00.000Z'
      );
      const malformed = ['create', 'malformed', 'a'.repeat(64), 'create-malformed', 'reference'];
      const rejected = outcome('create-malformed', {
        outcome: 'rejected',
        assetId: null,
        reason: 'malformed-command',
      });
      await seedCommand('create-malformed', malformed, rejected);

      await migrateAsset(upgrade);

      expect(await mentions(upgrade, 'user_gone')).toEqual({ source_cleanup: 1 });
      expect(
        (await upgrade.query('SELECT id, owner_subject FROM source_cleanup ORDER BY id')).rows
      ).toEqual([
        { id: 'source:done', owner_subject: null },
        { id: 'source:live', owner_subject: null },
        { id: 'source:pending', owner_subject: 'user_gone' },
      ]);

      await activateAs({ getConnectionUri: () => uri.toString() }, revision);
      const runtime = storesOf(uri.toString());
      upgraded.stores = runtime;
      const replay = (input: Acceptance) =>
        runtime.runPromise(LifecycleStore.use((store) => store.accept(input)));
      expect(await replay(create('create-live', live))).toEqual(created.live);
      expect(await replay(create('create-live', 'other'))).toMatchObject({
        reason: 'idempotency-conflict',
      });
      expect(await replay(create('create-gone', 'user_gone'))).toEqual(created.gone);
      expect(
        await replay({
          ...create('create-malformed', 'unused'),
          ownerSubject: undefined,
          canonical: JSON.stringify(malformed),
          decision: { kind: 'reject', reason: 'malformed-command' },
        })
      ).toEqual(rejected);
      expect(
        await runtime.runPromise(
          CleanupStore.use((store) => store.expireCommands(new Date('2029-12-31T00:00:00Z'), 100))
        )
      ).toBe(1);
    } finally {
      await upgraded.stores?.dispose();
      await close();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
