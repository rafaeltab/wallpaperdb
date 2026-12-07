import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Effect, ManagedRuntime } from 'effect';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { postgresUploadsLayer } from '../src/adapters/postgres/index.js';
import { IngestionStore, type UploadRecord } from '../src/capabilities/ingestion/index.js';
import { ControlledStore, metadata } from './helpers/ingestion.js';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drivenAdapterIntegrationTests, drivenAdapterUnitTests } from './helpers/tags.js';

function record(id: string, owner = 'profile'): UploadRecord {
  const wallpaper = {
    id,
    profileId: owner,
    metadata,
    originalFilename: 'wallpaper.png',
    uploadedAt: '2026-01-01T00:00:00.000Z',
  };
  return {
    wallpaper,
    state: 'uploading',
    attempts: 0,
    leaseToken: `lease-${id}`,
    event: {
      id: `event-${id}`,
      source: 'urn:wallpaperdb:ingestor',
      occurredAt: wallpaper.uploadedAt,
      correlationId: `workflow-${id}`,
      causationId: `command-${id}`,
      wallpaper,
    },
  };
}

function releasesFailedUploads(store: IngestionStore) {
  const failed = record('wlpr_failed', 'failed-owner');
  const quarantined = record('wlpr_quarantined', 'quarantined-owner');
  return Effect.gen(function* () {
    yield* store.reserve(failed, new Date());
    yield* store.defer(failed, new Date(), 1);
    expect(yield* store.assetDisposition(failed.wallpaper.id)).toBe('remove');
    expect(
      (yield* store.reserve(record('wlpr_replacement', 'failed-owner'), new Date()))._tag
    ).toBe('Reserved');
    yield* store.reserve(quarantined, new Date());
    yield* store.stored(quarantined);
    yield* store.defer({ ...quarantined, state: 'stored' }, new Date(), 1);
    const later = new Date(Date.now() + 3600_000);
    expect(
      (yield* store.claim(later, later, later, 100)).some(
        (entry) => entry.wallpaper.id === quarantined.wallpaper.id
      )
    ).toBe(false);
    expect(yield* store.assetDisposition(quarantined.wallpaper.id)).toBe('retain');
    expect(yield* store.assetDisposition('does-not-exist')).toBe('remove');
  });
}

function permitsHigherRetryLimits(store: IngestionStore) {
  return Effect.gen(function* () {
    for (const state of ['uploading', 'stored'] as const) {
      let candidate = record(`wlpr_${state}`, `owner-${state}`);
      let now = new Date(Date.now() + 3600_000);
      const maxAttempts = state === 'uploading' ? 4 : 11;
      yield* store.reserve(candidate, now);
      if (state === 'stored') {
        yield* store.stored(candidate);
        candidate = { ...candidate, state };
      }
      for (let attempts = 1; attempts < maxAttempts; attempts++) {
        yield* store.defer(candidate, now, maxAttempts);
        now = new Date(now.getTime() + 1);
        const claimed = yield* store.claim(now, now, now, 100);
        expect(claimed).toHaveLength(1);
        const next = claimed[0];
        if (!next) throw new Error('Missing retry');
        expect(next.wallpaper.id).toBe(candidate.wallpaper.id);
        expect(next.attempts).toBe(attempts);
        candidate = next;
      }
      yield* store.defer(candidate, now, maxAttempts);
      now = new Date(now.getTime() + 1);
      expect(yield* store.claim(now, now, now, 100)).toEqual([]);
    }
  });
}

describe('PostgreSQL ingestion contract', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let runtime: ManagedRuntime.ManagedRuntime<IngestionStore, unknown>;
  let databaseUrl: string;
  let database: pg.Client;
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    databaseUrl = container.getConnectionUri().replace('localhost', '127.0.0.1');
    database = new pg.Client({ connectionString: databaseUrl });
    await database.connect();
    await migrate(drizzle(database), {
      migrationsFolder: new URL('../drizzle', import.meta.url).pathname,
    });
    runtime = ManagedRuntime.make(postgresUploadsLayer({ databaseUrl }));
  }, 60_000);
  beforeEach(async () => {
    await database.query('TRUNCATE upload_outbox, wallpapers');
  });
  afterAll(async () => {
    try {
      await runtime?.dispose();
      if (database) {
        // The runtime's pool.end() can resolve before its sockets close. This
        // container belongs to the fixture, so wait for every other session.
        await vi.waitFor(async () => {
          const sessions = await database.query(
            "SELECT pid FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"
          );
          expect(sessions.rows).toEqual([]);
        });
      }
    } finally {
      try {
        // Client.end() awaits the observer socket closing, unlike Pool.end().
        await database?.end();
      } finally {
        await container?.stop();
      }
    }
  });

  it('requires repair of incomplete stored originals before upgrading legacy records without duplicate occurrences', async () => {
    await database.query('CREATE DATABASE legacy_ingestion');
    const url = new URL(databaseUrl);
    url.pathname = '/legacy_ingestion';
    const client = new pg.Client({ connectionString: url.toString() });
    const initial = await mkdtemp(join(tmpdir(), 'ingestor-migration-'));
    const migrationsFolder = new URL('../drizzle', import.meta.url).pathname;
    try {
      await client.connect();
      await mkdir(join(initial, 'meta'));
      const journal = JSON.parse(
        await readFile(join(migrationsFolder, 'meta/_journal.json'), 'utf8')
      );
      await writeFile(
        join(initial, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: journal.entries.slice(0, 1) })
      );
      await writeFile(
        join(initial, '0000_left_starjammers.sql'),
        await readFile(join(migrationsFolder, '0000_left_starjammers.sql'))
      );
      await migrate(drizzle(client), { migrationsFolder: initial });
      const uploadedAt = '2026-01-02T03:04:05.678Z';
      const originals = [
        {
          id: 'legacy-stored',
          owner: 'owner',
          state: 'stored',
          mimeType: 'image/png',
          extension: 'png',
          storageKey: 'legacy-stored/original.png',
        },
        {
          id: 'legacy-duplicate',
          owner: 'owner',
          state: 'uploading',
          mimeType: 'image/png',
          extension: 'png',
          storageKey: 'legacy-duplicate/original.png',
        },
        {
          id: 'legacy-uploading',
          owner: 'uploading-owner',
          state: 'uploading',
          mimeType: 'image/jpeg',
          extension: 'jpeg',
          storageKey: 'legacy-uploading/original.jpeg',
        },
        {
          id: 'legacy-processing',
          owner: 'processing-owner',
          state: 'processing',
          mimeType: 'image/jpeg',
          extension: 'jpg',
          storageKey: null,
        },
        {
          id: 'legacy-completed',
          owner: 'completed-owner',
          state: 'completed',
          mimeType: 'image/webp',
          extension: 'webp',
          storageKey: null,
        },
      ];
      for (const original of originals) {
        await client.query(
          `INSERT INTO wallpapers(id, user_id, content_hash, upload_state, file_type, mime_type, width, height, file_size_bytes, original_filename, storage_key, uploaded_at) VALUES ($1,$2,'hash',$3,'image',$4,1920,1080,3,'legacy-original',$5,$6)`,
          [
            original.id,
            original.owner,
            original.state,
            original.mimeType,
            original.storageKey,
            uploadedAt,
          ]
        );
      }
      await client.query(
        "INSERT INTO wallpapers(id,user_id,upload_state) VALUES ('legacy-interrupted','owner','uploading'), ('legacy-initiated','owner','initiated')"
      );
      await client.query(
        "INSERT INTO wallpapers(id,user_id,upload_state) VALUES ('legacy-incomplete-stored','repair-owner','stored')"
      );
      await expect(migrate(drizzle(client), { migrationsFolder })).rejects.toMatchObject({
        code: '23514',
        message: 'Committed upload metadata is incomplete; repair it before retrying migration',
      });
      const unchanged = await client.query(
        "SELECT id, upload_state FROM wallpapers WHERE id IN ('legacy-incomplete-stored', 'legacy-interrupted', 'legacy-initiated', 'legacy-duplicate') ORDER BY id"
      );
      expect(unchanged.rows).toEqual([
        { id: 'legacy-duplicate', upload_state: 'uploading' },
        { id: 'legacy-incomplete-stored', upload_state: 'stored' },
        { id: 'legacy-initiated', upload_state: 'initiated' },
        { id: 'legacy-interrupted', upload_state: 'uploading' },
      ]);
      expect(
        (await client.query("SELECT to_regclass('public.upload_outbox') AS relation")).rows
      ).toEqual([{ relation: null }]);
      await client.query(
        "UPDATE wallpapers SET content_hash = 'repaired-hash', file_type = 'image', mime_type = 'image/png', width = 1920, height = 1080, file_size_bytes = 3, original_filename = 'legacy.png', storage_key = 'legacy-incomplete-stored/original.png' WHERE id = 'legacy-incomplete-stored'"
      );
      await migrate(drizzle(client), { migrationsFolder });
      const rows = await client.query('SELECT * FROM wallpapers ORDER BY id');
      for (const original of originals.filter(({ id }) => id !== 'legacy-duplicate')) {
        expect(rows.rows.find((row) => row.id === original.id)).toMatchObject({
          upload_state: original.state,
          lease_token: `legacy-lease-${original.id}`,
          lease_expires_at: null,
          ingestion_snapshot: {
            id: `uploaded-${original.id}`,
            source: 'urn:wallpaperdb:ingestor',
            occurredAt: uploadedAt,
            correlationId: `ingestion-${original.id}`,
            causationId: `legacy-command-${original.id}`,
            wallpaper: {
              id: original.id,
              profileId: original.owner,
              originalFilename: 'legacy-original',
              uploadedAt,
              metadata: {
                fileType: 'image',
                mimeType: original.mimeType,
                width: 1920,
                height: 1080,
                fileSizeBytes: 3,
                contentHash: 'hash',
                extension: original.extension,
              },
            },
          },
        });
      }
      expect(rows.rows.find((row) => row.id === 'legacy-incomplete-stored')?.upload_state).toBe(
        'stored'
      );
      for (const id of ['legacy-duplicate', 'legacy-interrupted', 'legacy-initiated']) {
        expect(rows.rows.find((row) => row.id === id)).toMatchObject({
          upload_state: 'failed',
          ingestion_snapshot: null,
        });
      }
      const outbox = await client.query('SELECT * FROM upload_outbox ORDER BY wallpaper_id');
      expect(outbox.rows).toEqual(
        rows.rows
          .filter((row) => row.upload_state === 'stored')
          .map((row) => ({
            event_id: row.ingestion_snapshot.id,
            wallpaper_id: row.id,
            event: row.ingestion_snapshot,
            published_at: null,
            quarantined_at: null,
          }))
      );
      await client.query(
        "INSERT INTO wallpapers(id, user_id, content_hash, upload_state, file_type, mime_type, width, height, file_size_bytes, original_filename) VALUES ('later-reservation','later-owner','later-hash','uploading','image','image/png',1920,1080,3,'later.png')"
      );
      const beforeRerun = await client.query('SELECT * FROM wallpapers ORDER BY id');
      await migrate(drizzle(client), { migrationsFolder });
      expect((await client.query('SELECT * FROM wallpapers ORDER BY id')).rows).toEqual(
        beforeRerun.rows
      );
      expect(
        (await client.query('SELECT * FROM upload_outbox ORDER BY wallpaper_id')).rows
      ).toEqual(outbox.rows);
    } finally {
      await client.end();
      await rm(initial, { recursive: true, force: true });
    }
  });

  it('atomically reserves concurrent same-owner content once, including unfinished uploads', async () => {
    const outcomes = await runtime.runPromise(
      IngestionStore.use((store) =>
        Effect.all(
          [
            store.reserve(record('wlpr_first'), new Date()),
            store.reserve(record('wlpr_second'), new Date()),
          ],
          { concurrency: 2 }
        )
      )
    );
    expect(outcomes.map((item) => item._tag).sort()).toEqual(['Existing', 'Reserved']);
    expect(new Set(outcomes.map((item) => item.record.wallpaper.id)).size).toBe(1);
  });
  it('enforces complete committed image metadata against external database writes', async () => {
    const candidate = record('wlpr_constraint', 'constraint-owner');
    await runtime.runPromise(
      IngestionStore.use((store) =>
        Effect.gen(function* () {
          yield* store.reserve(candidate, new Date());
          yield* store.stored(candidate);
        })
      )
    );
    await expect(
      database.query("UPDATE wallpapers SET width = NULL WHERE id = 'wlpr_constraint'")
    ).rejects.toMatchObject({ code: '23514' });
  });
  it('rolls back stored state when its outbox occurrence cannot be committed', async () => {
    const first = record('wlpr_atomic_one', 'atomic-one');
    const second = record('wlpr_atomic_two', 'atomic-two');
    const collision = { ...second, event: { ...second.event, id: first.event.id } };
    await runtime.runPromise(
      IngestionStore.use((store) =>
        Effect.gen(function* () {
          yield* store.reserve(first, new Date());
          yield* store.stored(first);
          yield* store.reserve(collision, new Date());
          const result = yield* store.stored(collision).pipe(Effect.result);
          expect(result._tag).toBe('Failure');
          expect((yield* store.reserve(collision, new Date())).record.state).toBe('uploading');
        })
      )
    );
  });
  it('PostgreSQL releases failed uploads and preserves a lower retry limit quarantine', async () => {
    await runtime.runPromise(IngestionStore.use(releasesFailedUploads));
  });
  it('PostgreSQL permits higher retry limits for uploads and publications', async () => {
    await runtime.runPromise(IngestionStore.use(permitsHigherRetryLimits));
  });
  it('rejects stale transitions and obeys active leases and batch bounds', async () => {
    const candidate = record('wlpr_leased', 'leased-owner');
    const second = record('wlpr_leased_second', 'second-leased-owner');
    const expires = new Date(Date.now() + 3600_000);
    const renewedUntil = new Date(expires.getTime() + 120_000);
    await runtime.runPromise(
      IngestionStore.use((store) =>
        Effect.gen(function* () {
          yield* store.reserve(candidate, expires);
          yield* store.reserve(second, expires);
          expect(yield* store.stored({ ...candidate, leaseToken: 'other-worker' })).toBe(false);
          expect(
            yield* store.claim(new Date(expires.getTime() - 1), expires, renewedUntil, 1)
          ).toEqual([]);
          const firstBatch = yield* store.claim(expires, expires, renewedUntil, 1);
          expect(firstBatch).toHaveLength(1);
          const secondBatch = yield* store.claim(expires, expires, renewedUntil, 1);
          expect(secondBatch).toHaveLength(1);
          expect([...firstBatch, ...secondBatch].map((entry) => entry.wallpaper.id).sort()).toEqual(
            [candidate.wallpaper.id, second.wallpaper.id].sort()
          );
          expect(yield* store.claim(expires, expires, renewedUntil, 1)).toEqual([]);
          expect(yield* store.stored(candidate)).toBe(false);
          yield* store.published(candidate);
          expect((yield* store.reserve(candidate, renewedUntil)).record.state).toBe('uploading');
          const reclaimed = yield* store.claim(renewedUntil, expires, renewedUntil, 100);
          expect(reclaimed.map((entry) => entry.wallpaper.id).sort()).toEqual(
            [candidate.wallpaper.id, second.wallpaper.id].sort()
          );
          yield* store.expireIntents(renewedUntil);
        })
      )
    );
  });
  it('claims committed publication once across workers and preserves its occurrence after a retry', async () => {
    const draft = record('wlpr_outbox', 'outbox-owner');
    const original = {
      ...draft,
      event: {
        ...draft.event,
        traceContext: { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01' },
      },
    };
    const claimTime = new Date(Date.now() + 60_000);
    await runtime.runPromise(
      IngestionStore.use((store) =>
        Effect.gen(function* () {
          yield* store.reserve(original, new Date(0));
          expect(yield* store.stored(original)).toBe(true);
          const claims = yield* Effect.all(
            [
              store.claim(claimTime, claimTime, new Date(claimTime.getTime() + 60_000), 100),
              store.claim(claimTime, claimTime, new Date(claimTime.getTime() + 60_000), 100),
            ],
            { concurrency: 2 }
          );
          const claimed = claims
            .flat()
            .filter((item) => item.wallpaper.id === original.wallpaper.id);
          expect(claimed).toHaveLength(1);
          const first = claimed[0];
          if (!first) throw new Error('Missing claimed upload');
          expect(first.event).toEqual(original.event);
          yield* store.defer(original, claimTime, 1);
          yield* store.defer(first, claimTime, 10);
          const later = new Date(claimTime.getTime() + 120_000);
          const retried = (yield* store.claim(later, later, later, 100)).find(
            (item) => item.wallpaper.id === original.wallpaper.id
          );
          expect(retried?.attempts).toBe(1);
          expect(retried?.event).toEqual(original.event);
          if (!retried) throw new Error('Missing retry');
          yield* store.published(retried);
          expect(
            (yield* store.claim(later, later, later, 100)).some(
              (item) => item.wallpaper.id === original.wallpaper.id
            )
          ).toBe(false);
        })
      )
    );
  });
});

// The controlled store satisfies the same shared contract cases without infrastructure.
describe('controlled ingestion store contract', drivenAdapterUnitTests, () => {
  it('controlled releases failed uploads and preserves a lower retry limit quarantine', async () => {
    await Effect.runPromise(releasesFailedUploads(new ControlledStore()));
  });
  it('controlled permits higher retry limits for uploads and publications', async () => {
    await Effect.runPromise(permitsHigherRetryLimits(new ControlledStore()));
  });
});
