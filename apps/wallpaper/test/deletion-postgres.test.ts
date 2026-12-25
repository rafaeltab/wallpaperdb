import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { Cause, Exit, ManagedRuntime } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOperator } from '../scripts/operator.js';
import { workflowPostgresLayer } from '../src/adapters/workflow/index.js';
import { publishedOutboxLayer } from '../src/adapters/retention/index.js';
import { recoverConfirmation } from '../src/adapters/asset-workflow/index.js';
import { Creation, WorkflowDelivery } from '../src/capabilities/creation/index.js';
import { PublishedOutbox } from '../src/capabilities/retention/index.js';
import {
  deletionRuntime,
  deletionStoreContract,
  erase,
  erasureTrace,
} from './contracts/deletion-store.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

let container: StartedTestContainer;
let pool: Pool;
const databaseUrl = (name = 'wallpaper') =>
  `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/${name}`;
beforeAll(async () => {
  container = await new GenericContainer('postgres:16-alpine')
    .withEnvironment({ POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'wallpaper' })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  pool = new Pool({ connectionString: databaseUrl() });
  await migrate(drizzle(pool), { migrationsFolder: './drizzle' });
});
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});
beforeEach(async () => {
  // A claim takes the ten oldest messages, so none may be left by an earlier test.
  await pool.query('TRUNCATE contributor_erasures, wallpaper_workflow_outbox');
});
function setup() {
  const fixture = deletionRuntime(
    workflowPostgresLayer({
      databaseUrl: databaseUrl(),
      maxAttempts: 3,
      retryDelayMs: 0,
      leaseMs: 60_000,
    })
  );
  const claimed = async (wallpaperId: string) =>
    (await fixture.runtime.runPromise(WorkflowDelivery.use((d) => d.claim()))).filter(
      (message) => message.wallpaperId === wallpaperId
    );
  return { ...fixture, claimed, [Symbol.asyncDispose]: fixture.close };
}
async function tablesHolding(...values: string[]) {
  const { rows } = await pool.query<{ table_name: string }>(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
  );
  const holding: string[] = [];
  for (const { table_name } of rows) {
    const found = await pool.query(
      `SELECT 1 FROM "${table_name}" t WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) v WHERE t::text LIKE '%' || v || '%') LIMIT 1`,
      [values]
    );
    if (found.rowCount) holding.push(table_name);
  }
  return holding;
}

describe('PostgreSQL deletion store', drivenAdapterIntegrationTests, () => {
  deletionStoreContract(drivenAdapterIntegrationTests, setup);

  it("replaces the Wallpaper's messages with its deletion", async () => {
    await using s = setup();
    const { id, assetId } = await s.publish('pg-messages', 'key');
    await s.deletion((d) => d.deleteWallpaper(id));
    const messages = await s.claimed(id);
    expect(messages.map(({ destination, event }) => ({ destination, event }))).toEqual([
      {
        destination: 'asset-delete',
        event: {
          specversion: '1.0',
          id: `asset-delete:${id}`,
          source: 'https://wallpaperdb/wallpaper',
          type: 'asset.command.delete',
          time: expect.any(String),
          datacontenttype: 'application/json',
          correlationid: id,
          data: { commandId: `delete:${id}`, applicationReference: id, assetId },
        },
      },
      {
        destination: 'deletion',
        event: {
          specversion: '1.0',
          id: `deleted:${id}`,
          source: 'https://wallpaperdb/wallpaper',
          type: 'wallpaper.deleted',
          time: expect.any(String),
          datacontenttype: 'application/json',
          correlationid: id,
          data: { wallpaperId: id, assetId, version: 2 },
        },
      },
    ]);
  });

  it('tells an operator which Assets lost their Wallpaper, and takes no other arguments', async () => {
    await using s = setup();
    const { id, assetId } = await s.publish('pg-operator', 'deleted');
    const kept = await s.publish('pg-operator', 'kept');
    await s.deletion((d) => d.deleteWallpaper(id));
    const directory = await mkdtemp(join(tmpdir(), 'wallpaper-operator-'));
    try {
      const workflow = join(directory, 'workflow.json');
      const credential = { user: 'test', password: 'test' };
      await writeFile(
        workflow,
        JSON.stringify({
          ownerNamespace: 'authors',
          credential,
          contributorErasure: { credential },
          identityProviders: [
            {
              issuer: 'https://identity.example.test',
              jwksUrl: 'https://identity.example.test/jwks.json',
              ownerNamespace: 'authors',
              audience: [],
              authorizedParties: [],
              requireAuthorizedParty: false,
            },
          ],
          operatorNotification: { url: 'http://127.0.0.1:1/events', token: 'test' },
          maxAttempts: 3,
          retryDelayMs: 1,
          pollMs: 1,
          shutdownTimeoutMs: 1000,
        })
      );
      vi.stubEnv('DATABASE_URL', databaseUrl());
      vi.stubEnv('NATS_URL', 'nats://127.0.0.1:1');
      vi.stubEnv('WALLPAPER_WORKFLOW_FILE', workflow);
      const answer = await runOperator(['deleted-assets']);
      expect(answer).toEqual({ owner: 'wallpaper', ended: expect.arrayContaining([assetId]) });
      expect(JSON.stringify(answer)).not.toContain(kept.assetId);
      for (const args of [
        [],
        ['unknown'],
        ['recover-outbox'],
        ['deleted-assets', '--id', 'x'],
        ['deleted-assets', 'extra'],
      ])
        await expect(runOperator(args)).rejects.toThrow('Select');
    } finally {
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lists a published Wallpaper exactly as its event announced it', async () => {
    await using s = setup();
    const { id } = await s.publish('pg-listed', 'key');
    const publication = (await s.claimed(id)).find(
      ({ destination }) => destination === 'publication'
    );
    const listed = await s.creation((c) => c.listPublished({ after: undefined, limit: 1000 }));
    expect(listed.find(({ wallpaperId }) => wallpaperId === id)).toEqual({
      ...Object(publication?.event.data),
      publishedAt: publication?.event.time,
    });
  });

  it('treats a published Wallpaper without its facts as a defect, not as an outage', async () => {
    await using s = setup();
    const { id } = await s.publish('pg-broken', 'key');
    await pool.query("UPDATE wallpaper_intents SET state = state - 'publishedAt' WHERE id = $1", [
      id,
    ]);
    try {
      const listed = await s.runtime.runPromiseExit(
        Creation.use((c) => c.listPublished({ after: undefined, limit: 1000 }))
      );
      expect(Exit.isFailure(listed) && Cause.hasDies(listed.cause)).toBe(true);
    } finally {
      await pool.query(
        `UPDATE wallpaper_intents SET state = state || '{"publishedAt":"2040-01-20T00:00:00.000Z"}' WHERE id = $1`,
        [id]
      );
    }
  });

  it('names an erased contributor only in the fence until sent and expired', async () => {
    await using s = setup();
    const names = ['pg-erased', 'pg-key'] as const;
    const { id } = await s.publish(names[0], `${names[1]}-p`);
    await s.attach(names[0], `${names[1]}-a`);
    await s.begin(names[0], `${names[1]}-b`);
    await s.deletion((d) => d.eraseContributor(erase('pg-scrubbed', names[0])));
    expect((await s.claimed(id)).map((m) => m.event)).toMatchObject([erasureTrace, erasureTrace]);
    expect(await tablesHolding(...names)).toEqual(['contributor_erasures']);
    const far = new Date(9e13);
    const due = await s.store((d) => d.claimResult(far, far));
    if (due) await s.store((d) => d.resultSent(due));
    await s.store((d) => d.removeExpired(far));
    expect(await tablesHolding(...names)).toEqual([]);
  });

  it('removes a retained Source confirmation, and recovers a retained creation result', async () => {
    await using s = setup();
    const retain = (
      id: string,
      type: string,
      data: Record<string, unknown>,
      target: { kind: 'wallpaper' | 'asset'; id: string }
    ) =>
      s.runtime.runPromise(
        WorkflowDelivery.use((d) =>
          d.quarantine(
            id,
            JSON.stringify(assetEvent(id, type, data)),
            'confirmation-exhausted',
            target
          )
        )
      );
    const attached = await s.attach('pg-retained', 'attached');
    const retainSource = (id: string) =>
      retain(
        id,
        'asset.source.accepted',
        {
          assetId: attached.assetId,
          assetType: 'wallpaper',
          candidateId: 'pg-retained-candidate',
          sourceId: 'pg-retained-source',
          defaultSourceId: 'pg-retained-source',
          initialAnalysisSourceId: 'pg-retained-source',
          sourceSetRevision: '1',
          deliveryRevision: '1',
        },
        { kind: 'asset', id: attached.assetId }
      );
    await retainSource('pg-source-before');
    const begun = await s.begin('pg-retained', 'begun');
    await retain(
      begun.creationEventId,
      'asset.command.result',
      {
        commandId: begun.commandId,
        applicationReference: begun.id,
        outcome: 'created',
        assetId: 'pg-retained-late',
      },
      { kind: 'wallpaper', id: begun.id }
    );
    await s.deletion((d) => d.deleteWallpaper(attached.id));
    await s.deletion((d) => d.deleteWallpaper(begun.id));
    await retainSource('pg-source-after');
    expect(await tablesHolding('pg-retained-candidate', 'pg-retained-source')).toEqual([]);
    const recovery = recoverConfirmation(quarantineId(begun.creationEventId));
    expect(await s.runtime.runPromise(recovery)).toBe(true);
    expect(await s.claimed(begun.id)).toMatchObject([
      { destination: 'asset-delete', event: { data: { assetId: 'pg-retained-late' } } },
    ]);
  });

  it('keeps deletion messages from pruning until they are sent, and then still accepts a refusal', async () => {
    await using s = setup();
    const retention = ManagedRuntime.make(publishedOutboxLayer({ databaseUrl: databaseUrl() }));
    const prune = () =>
      retention.runPromise(
        PublishedOutbox.use((outbox) => outbox.prune(new Date('9999-01-01T00:00:00.000Z')))
      );
    try {
      await prune();
      const { id, assetId } = await s.publish('pg-pruned', 'key');
      await s.deletion((d) => d.deleteWallpaper(id));
      expect(await prune()).toBe(0);
      const messages = await s.claimed(id);
      expect(messages).toHaveLength(2);
      expect(await prune()).toBe(0);
      for (const message of messages)
        await s.runtime.runPromise(WorkflowDelivery.use((d) => d.complete(message)));
      expect(await prune()).toBe(2);
      const answer = {
        wallpaperId: id,
        commandId: `delete:${id}`,
        creationEventId: `asset-delete:${id}`,
        assetId,
      };
      expect(await s.creation((c) => c.assetResult({ ...answer, outcome: 'rejected' }))).toBe(
        'requires-attention'
      );
      expect(
        await s.creation((c) => c.assetResult({ ...answer, outcome: 'already-deleted' }))
      ).toBe('applied');
    } finally {
      await retention.dispose();
    }
  });

  it('keeps a refused Asset deletion open when an operator replays it', async () => {
    await using s = setup();
    const { id, assetId } = await s.attach('pg-refused', 'key');
    await s.deletion((d) => d.deleteWallpaper(id));
    const refusal = assetEvent(`asset-delete:${id}`, 'asset.command.result', {
      commandId: `delete:${id}`,
      applicationReference: id,
      outcome: 'rejected',
      assetId,
      reason: 'unavailable-asset',
    });
    await s.runtime.runPromise(
      WorkflowDelivery.use((d) =>
        d.quarantine(refusal.id, JSON.stringify(refusal), 'rejected-deletion')
      )
    );
    const recoveryId = quarantineId(refusal.id);
    expect(await s.runtime.runPromise(recoverConfirmation(recoveryId))).toBe(false);
    expect(
      await s.runtime.runPromise(WorkflowDelivery.use((d) => d.retainedConfirmation(recoveryId)))
    ).toBe(JSON.stringify(refusal));
  });

  it.each(['complete', 'failed'] as const)(
    'deletes the late Asset when a sender had claimed its creation and then reports it %s',
    async (settlement) => {
      await using s = setup();
      const wallpaper = await s.begin(`pg-claimed-${settlement}`, 'key');
      const [creation] = await s.claimed(wallpaper.id);
      if (!creation) throw new Error('Expected the claimed creation');
      await s.deletion((d) => d.deleteWallpaper(wallpaper.id));
      await s.runtime.runPromise(WorkflowDelivery.use((d) => d[settlement](creation)));
      expect(await s.claimed(wallpaper.id)).toEqual([]);
      const created = {
        wallpaperId: wallpaper.id,
        commandId: wallpaper.commandId,
        creationEventId: wallpaper.creationEventId,
        outcome: 'created' as const,
        assetId: `late-${settlement}`,
      };
      expect(await s.creation((c) => c.assetResult(created))).toBe('applied');
      expect(await s.creation((c) => c.assetResult(created))).toBe('ignored');
      expect(await s.claimed(wallpaper.id)).toMatchObject([
        { destination: 'asset-delete', event: { data: { assetId: `late-${settlement}` } } },
      ]);
    }
  );

  it.each(['complete', 'failed'] as const)(
    'keeps the deletion messages when a sender had claimed the publication and then reports it %s',
    async (settlement) => {
      await using s = setup();
      const wallpaper = await s.publish(`pg-publishing-${settlement}`, 'key');
      const publication = (await s.claimed(wallpaper.id)).find(
        ({ destination }) => destination === 'publication'
      );
      if (!publication) throw new Error('Expected the claimed publication');
      await s.deletion((d) => d.deleteWallpaper(wallpaper.id));
      await s.runtime.runPromise(WorkflowDelivery.use((d) => d[settlement](publication)));
      expect((await s.claimed(wallpaper.id)).map(({ destination }) => destination)).toEqual([
        'asset-delete',
        'deletion',
      ]);
    }
  );

  it('waits for a creation in progress, so none slips past the fence', async () => {
    await using s = setup();
    const owner = { namespace: 'authors', subject: 'pg-in-progress' };
    // Holds the creation's transaction open on the unique request key it wants to insert.
    const blocker = await pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `INSERT INTO wallpaper_intents (id, owner_namespace, contributor_id, request_key, state)
         VALUES ('pg-blocker', $1, $2, 'key', '{"id":"pg-blocker","state":"failed"}')`,
        [owner.namespace, owner.subject]
      );
      const creating = s.begin(owner.subject, 'key');
      await expect.poll(waitingSessions).toBe(1);
      const erasing = s.deletion((d) => d.eraseContributor(erase('pg-in-progress', owner.subject)));
      await expect.poll(waitingSessions).toBe(2);
      const refused = s.creation((c) => c.begin(owner, 'another'));
      await blocker.query('ROLLBACK');
      const wallpaper = await creating;
      expect(await erasing).toBe('erased');
      await refused;
      expect(await s.creation((c) => c.list(owner))).toEqual([]);
      expect(await s.creation((c) => c.get(owner, wallpaper.id))).toEqual({ kind: 'unavailable' });
      expect(await s.creation((c) => c.begin(owner, 'late'))).toEqual({
        kind: 'contributor-erased',
      });
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  });

  it('finishes only when no Wallpaper is left, also with two commands at once', async () => {
    await using s = setup();
    const owner = { namespace: 'authors', subject: 'pg-two-commands' };
    for (let index = 0; index < 5; index++) await s.begin(owner.subject, `key-${index}`);
    await Promise.all(
      ['pg-first', 'pg-second'].map((id) =>
        s.deletion((d) => d.eraseContributor(erase(id, owner.subject)))
      )
    );
    expect(await s.creation((c) => c.list(owner))).toEqual([]);
    const later = new Date('9999-01-01T00:00:00.000Z');
    const claim = () => s.store((d) => d.claimResult(new Date(), later));
    const results = [await claim(), await claim()];
    expect(results.reduce((sum, result) => sum + (result?.deletedWallpapers ?? 0), 0)).toBe(5);
  });
});

const quarantineId = (id: string) => createHash('sha256').update(id).digest('hex');
const assetEvent = (causationid: string, type: string, data: Record<string, unknown>) => ({
  specversion: '1.0',
  id: causationid,
  source: 'https://wallpaperdb/asset',
  type,
  time: '2026-12-24T00:00:00.000Z',
  datacontenttype: 'application/json',
  causationsource:
    type === 'asset.command.result'
      ? 'https://wallpaperdb/wallpaper'
      : 'https://wallpaperdb/asset/authors',
  causationid,
  correlationid: 'intent',
  data,
});

async function waitingSessions() {
  const { rows } = await pool.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock'"
  );
  return rows[0]?.count;
}

it(
  'gives existing published Wallpapers version 1 and the time of their publication',
  drivenAdapterIntegrationTests,
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'wallpaper-migrations-'));
    await pool.query('CREATE DATABASE upgrade');
    const upgrade = new Pool({ connectionString: databaseUrl('upgrade') });
    try {
      await cp('./drizzle', directory, { recursive: true });
      const journalPath = join(directory, 'meta/_journal.json');
      const journal = JSON.parse(await readFile(journalPath, 'utf8'));
      journal.entries = journal.entries.filter(({ tag }: { tag: string }) => tag < '0006');
      await writeFile(journalPath, JSON.stringify(journal));
      await migrate(drizzle(upgrade), { migrationsFolder: directory });
      const createdAt = '2026-10-22T00:00:00.000Z';
      for (const [id, state] of [
        ['a-unpublished', 'awaiting-source'],
        ['b-announced', 'published'],
        ['c-pruned', 'published'],
      ])
        await upgrade.query(
          `INSERT INTO wallpaper_intents (id, owner_namespace, contributor_id, request_key, state)
           VALUES ($1::text, 'authors', 'creator', $1, jsonb_build_object('state', $2::text, 'createdAt', $3::text))`,
          [id, state, createdAt]
        );
      await upgrade.query(
        `INSERT INTO wallpaper_workflow_outbox (id, wallpaper_id, destination, event)
         VALUES ('published:b-announced', 'b-announced', 'publication', '{"time":"2026-10-23T00:00:00.000Z"}')`
      );
      await migrate(drizzle(upgrade), { migrationsFolder: './drizzle' });
      const { rows } = await upgrade.query('SELECT state FROM wallpaper_intents ORDER BY id');
      const published = { state: 'published', createdAt, version: 1 };
      expect(rows.map(({ state }) => state)).toEqual([
        { state: 'awaiting-source', createdAt, version: 0 },
        { ...published, publishedAt: '2026-10-23T00:00:00.000Z' },
        { ...published, publishedAt: createdAt },
      ]);
    } finally {
      await upgrade.end();
      await rm(directory, { recursive: true, force: true });
    }
  }
);
