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
import { expiryContract } from './contracts/expiry.js';
import { ownerErasureContract } from './contracts/lifecycle-store.js';
import { activateAs } from './fixtures/authority.js';
import { claimAt } from './fixtures/cleanup.js';
import { setSources } from './fixtures/owned-sources.js';
import { mentions, migrateAsset, openPool } from './helpers/postgres.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const day = 24 * 60 * 60 * 1000;
const makeStores = (databaseUrl: string) => {
  const options = { databaseUrl, maxAttempts: 1, retryDelayMs: 1, leaseMs: 1000 };
  return ManagedRuntime.make(
    Layer.mergeAll(
      lifecyclePostgresLayer({ ...options, revision: 'revision-1' }),
      sourcePostgresLayer(options),
      cleanupPostgresLayer(options)
    )
  );
};
let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
let pool: Pool;
let closePool: (() => Promise<void>) | undefined;
let stores: ReturnType<typeof makeStores>;
beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine').start();
  ({ pool, close: closePool } = openPool(container.getConnectionUri()));
  await migrateAsset(pool);
  await activateAs(container, 'revision-1');
  stores = makeStores(container.getConnectionUri());
});
afterAll(async () => {
  await stores?.dispose();
  await closePool?.();
  await container?.stop();
});

const accept = (
  commandId: string,
  applicationId: string,
  decision: Acceptance['decision'],
  ownerSubject?: string
) =>
  stores.runPromise(
    LifecycleStore.use((store) =>
      store.accept({
        revision: 'revision-1',
        applicationId,
        canonical: JSON.stringify([decision.kind, commandId]),
        ...(ownerSubject ? { ownerSubject } : {}),
        correlation: { commandId, applicationReference: 'reference' },
        decision,
        context: { occurrence: { source: 'https://test/erasure', id: commandId } },
      })
    )
  );
const create = async (commandId: string, subject: string, namespace = 'clerk') => {
  const created = await accept(
    commandId,
    'wallpaper',
    { kind: 'create', assetType: 'wallpaper', owner: { namespace, subject } },
    subject
  );
  if (created.outcome !== 'created') throw new Error('Expected Asset');
  return created.assetId;
};
const remove = (commandId: string, assetId: string) =>
  accept(commandId, 'wallpaper', {
    kind: 'delete',
    assetId,
    evidenceRetentionMsByType: { wallpaper: 7 * day },
  });
const erase = (commandId: string, subject: string) =>
  accept(
    commandId,
    'user',
    {
      kind: 'erase-owner',
      owner: { namespace: 'clerk', subject },
      fencedUntil: new Date(Date.now() + 14 * day),
    },
    subject
  );
const dueSources = async () =>
  (await stores.runPromise(claimAt(Date.now()))).flatMap((work) =>
    work.target.kind === 'source' ? [{ work, sourceId: work.target.sourceId }] : []
  );
const sourceIds = (due: Awaited<ReturnType<typeof dueSources>>) =>
  due.map(({ sourceId }) => sourceId).sort();
const complete = async (due: Awaited<ReturnType<typeof dueSources>>) => {
  for (const { work } of due)
    await stores.runPromise(CleanupStore.use((store) => store.completed(work)));
};

ownerErasureContract(drivenAdapterIntegrationTests, async () => ({
  port: await stores.runPromise(LifecycleStore),
  close: async () => {},
}));

it(
  'makes all bytes an erased Owner still retains reclaimable at once, and no one else’s',
  drivenAdapterIntegrationTests,
  async () => {
    const later = new Date(Date.now() + 7 * day);
    const live = await create('due-live', 'user_due');
    await stores.runPromise(setSources(live, ['due-replaced']));
    await stores.runPromise(setSources(live, ['due-current'], later));
    const deletedEarlier = await create('due-earlier', 'user_due');
    await stores.runPromise(setSources(deletedEarlier, ['due-earlier']));
    await remove('due-remove-earlier', deletedEarlier);
    for (const [name, subject, namespace] of [
      ['due-bystander', 'user_bystander', 'clerk'],
      ['due-namespace', 'user_due', 'other'],
    ] as const) {
      const other = await create(name, subject, namespace);
      await stores.runPromise(setSources(other, [name]));
      await remove(`${name}-remove`, other);
    }
    expect(await dueSources()).toEqual([]);

    expect(await erase('due-erase', 'user_due')).toMatchObject({ deletedAssets: 1 });

    const due = await dueSources();
    expect(sourceIds(due)).toEqual(['due-current', 'due-earlier', 'due-replaced']);
    await complete(due);
  }
);

it(
  'announces the end of every erased Asset without saying what ended it',
  drivenAdapterIntegrationTests,
  async () => {
    const [first, second, deleted] = await Promise.all(
      ['announce-1', 'announce-2', 'announce-3'].map((id) => create(id, 'user_announced'))
    );
    await stores.runPromise(setSources(first, ['announced-source']));
    await remove('announce-remove', deleted);
    await erase('announce-erase', 'user_announced');
    const { rows } = await pool.query(
      `SELECT asset_id, snapshot, context FROM capability_announcements
       WHERE asset_id = ANY($1::text[]) AND (snapshot->>'terminal')::boolean`,
      [[first, second, deleted]]
    );
    const ended = (assetId: string, context: unknown) => ({
      asset_id: assetId,
      snapshot: expect.objectContaining({ assetId, terminal: true, capabilities: [] }),
      context,
    });
    expect(rows).toHaveLength(3);
    expect(rows).toEqual(
      expect.arrayContaining([
        ended(first, null),
        ended(second, null),
        ended(deleted, { occurrence: { source: 'https://test/erasure', id: 'announce-remove' } }),
      ])
    );
  }
);

it(
  'keeps an erased Owner only on unreclaimed bytes and in the fence',
  drivenAdapterIntegrationTests,
  async () => {
    await stores.runPromise(setSources(await create('scrub', 'user_scrub'), ['scrub-source']));
    await erase('scrub-erase', 'user_scrub');
    expect(await mentions(pool, 'user_scrub')).toEqual({ erased_owners: 1, source_cleanup: 1 });

    expect(
      await accept(
        'scrub-late',
        'wallpaper',
        {
          kind: 'create',
          assetType: 'wallpaper',
          owner: { namespace: 'clerk', subject: 'user_scrub' },
        },
        'user_scrub'
      )
    ).toMatchObject({ outcome: 'rejected', reason: 'owner-erased' });
    await complete(await dueSources());
    expect(await mentions(pool, 'user_scrub')).toEqual({ erased_owners: 1 });

    await stores.runPromise(
      CleanupStore.use((store) => store.expireOwnerFences(new Date(Date.now() + 15 * day), 100))
    );
    expect(await mentions(pool, 'user_scrub')).toEqual({});
  }
);

it(
  'leaves quarantined bytes and their Owner for an operator, whose recovery makes them reclaimable',
  drivenAdapterIntegrationTests,
  async () => {
    const asset = await create('stuck', 'user_stuck');
    await stores.runPromise(setSources(asset, ['stuck-source']));
    await erase('stuck-erase', 'user_stuck');
    const [first] = await dueSources();
    if (!first) throw new Error('Expected due Source');
    // One attempt is this store's whole budget.
    await stores.runPromise(CleanupStore.use((store) => store.failed(first.work)));

    expect(await erase('stuck-erase-again', 'user_stuck')).toMatchObject({
      outcome: 'owner-erased',
      deletedAssets: 0,
    });
    expect(await dueSources()).toEqual([]);
    expect(await mentions(pool, 'user_stuck')).toEqual({ erased_owners: 1, source_cleanup: 1 });

    expect(
      await stores.runPromise(CleanupStore.use((store) => store.recover('source:stuck-source')))
    ).toBe(true);
    const recovered = await dueSources();
    expect(sourceIds(recovered)).toEqual(['stuck-source']);
    await complete(recovered);
    expect(await mentions(pool, 'user_stuck')).toEqual({ erased_owners: 1 });
  }
);

it(
  'waits for a creation already in progress for the same Owner and deletes its Asset',
  drivenAdapterIntegrationTests,
  async () => {
    const blocker = await pool.connect();
    const waiting = async () =>
      (await pool.query('SELECT count(*)::int AS count FROM pg_locks WHERE NOT granted')).rows[0]
        .count;
    try {
      // Holds the creation after it inserted its Asset and before it commits.
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE asset_commands IN SHARE MODE');
      const creating = create('race', 'user_race');
      await expect.poll(waiting, { timeout: 5000 }).toBe(1);
      const erasing = erase('race-erase', 'user_race');
      await expect.poll(waiting, { timeout: 5000 }).toBe(2);
      await blocker.query('COMMIT');
      await creating;
      expect(await erasing).toMatchObject({ outcome: 'owner-erased', deletedAssets: 1 });
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await mentions(pool, 'user_race')).toEqual({ erased_owners: 1 });
  }
);

it(
  'publishes the erasure with the count of the first command after a repeated one',
  drivenAdapterIntegrationTests,
  async () => {
    await create('publish', 'user_publish');
    await erase('publish-erase', 'user_publish');
    await erase('publish-erase', 'user_publish');
    const published = await stores.runPromise(ResultOutbox.use((outbox) => outbox.claim(100)));
    expect(
      published
        .map(({ result, applicationId }) => ({ result, applicationId }))
        .filter(({ result }) => result.commandId === 'publish-erase')
    ).toEqual([
      {
        applicationId: 'user',
        result: {
          commandId: 'publish-erase',
          applicationReference: 'reference',
          outcome: 'owner-erased',
          assetId: null,
          deletedAssets: 1,
        },
      },
    ]);
  }
);

expiryContract('erased Owners', drivenAdapterIntegrationTests, async () => {
  await pool.query('TRUNCATE erased_owners');
  return {
    expire: (await stores.runPromise(CleanupStore)).expireOwnerFences,
    record: async (id, at) => {
      await pool.query(
        `INSERT INTO erased_owners (owner_namespace, owner_subject, application_id, command_id, expires_at) VALUES ('clerk', $1, 'user', $1, $2)`,
        [id, at]
      );
    },
    remaining: async () =>
      (
        await pool.query<{ owner_subject: string }>(
          'SELECT owner_subject FROM erased_owners ORDER BY expires_at'
        )
      ).rows.map((row) => row.owner_subject),
    close: async () => {},
  };
});
