import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import {
  ConsumerHealth,
  natsConsumerLayer,
  natsEventsLayer,
} from '../src/adapters/events/index.js';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CatalogProjection, type ProjectionInput } from '../src/capabilities/catalog/index.js';
import { CatalogPostgresLayer } from '../src/adapters/catalog/index.js';
import { Catalog } from '../src/capabilities/delivery/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const profileUpdate = {
  kind: 'profile',
  occurrence: { source: 'users', id: 'profile-1' },
  occurredAt: '2026-01-01T00:00:00.000Z',
  profile: {
    id: 'profile-one',
    version: 1,
    pictureId: 'picture-1',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
  asset: {
    id: 'picture-1',
    storageBucket: 'pictures',
    storageKey: 'picture-1.webp',
    mimeType: 'image/webp',
    width: 256,
    height: 256,
    fileSizeBytes: 500,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
} satisfies ProjectionInput;

describe('PostgreSQL catalog contract', drivenAdapterIntegrationTests, () => {
  let container: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let observer: Client;
  let runtime: ManagedRuntime.ManagedRuntime<Catalog | CatalogProjection, unknown>;
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    observer = new Client({ connectionString: container.getConnectionUri() });
    await observer.connect();
    await migrate(drizzle(observer), { migrationsFolder: './drizzle' });
    const postgres = CatalogPostgresLayer({ databaseUrl: container.getConnectionUri() });
    runtime = ManagedRuntime.make(postgres);
  });
  beforeEach(async () => {
    await observer.query(
      'TRUNCATE catalog_processed, profile_picture_assets, profile_picture_heads'
    );
  });
  afterAll(async () => {
    try {
      await runtime?.dispose();
      if (observer) {
        // Pool.end() can finish before runtime sockets close. This fixture owns
        // the database, so wait for every other session before stopping it.
        await vi.waitFor(async () => {
          const sessions = await observer.query(
            "SELECT pid FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()"
          );
          expect(sessions.rows).toEqual([]);
        });
      }
    } finally {
      try {
        // Client.end() awaits the observer socket, unlike Pool.end().
        await observer?.end();
      } finally {
        await container?.stop();
      }
    }
  });

  it('cancels a blocked transaction, releases its connection, and permits replay', async () => {
    const blocker = new Client({ connectionString: container.getConnectionUri() });
    await blocker.connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE profile_picture_assets IN ACCESS EXCLUSIVE MODE');
    const controller = new AbortController();
    let outcome: 'completed' | 'interrupted' | undefined;
    const pending = runtime
      .runPromise(
        CatalogProjection.use((service) => service.accept(profileUpdate)),
        { signal: controller.signal }
      )
      .then(
        () => {
          outcome = 'completed';
          return outcome;
        },
        () => {
          outcome = 'interrupted';
          return outcome;
        }
      );
    try {
      await expect
        .poll(async () => {
          const { rows } = await observer.query(
            `SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'insert into "profile_picture_assets"%'`
          );
          return rows[0]?.count;
        })
        .toBe(1);
      controller.abort();
      await expect.poll(() => outcome, { timeout: 500 }).toBe('interrupted');
      await expect
        .poll(async () => {
          const { rows } = await observer.query(
            `SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'insert into "profile_picture_assets"%'`
          );
          return rows[0]?.count;
        })
        .toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      await blocker.end();
    }
    expect(await pending).toBe('interrupted');
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture('picture-1')))
    ).toBeNull();
    await runtime.runPromise(CatalogProjection.use((service) => service.accept(profileUpdate)));
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture('picture-1')))
    ).toMatchObject({ storageKey: 'picture-1.webp' });
  });

  it('stops a consumer blocked in PostgreSQL and leaves its delivery pending', async () => {
    const Tester = createDefaultTesterBuilder()
      .with(DockerTesterBuilder)
      .with(NatsTesterBuilder)
      .build();
    const tester = new Tester()
      .withNats((n) => n.withJetstream())
      .withStream('ASSET')
      .withStream('PROFILE');
    await tester.setup();
    const options = {
      url: tester.nats.config.endpoints.fromHost,
      stream: 'ASSET',
      serviceName: 'catalog-shutdown',
      retryDelayMs: 10,
      shutdownTimeoutMs: 250,
    };
    const consumer = ManagedRuntime.make(
      natsConsumerLayer(options).pipe(
        Layer.provide(natsEventsLayer(options)),
        Layer.provide(CatalogPostgresLayer({ databaseUrl: container.getConnectionUri() }))
      )
    );
    const blocker = new Client({ connectionString: container.getConnectionUri() });
    await blocker.connect();
    try {
      expect(await consumer.runPromise(Effect.flatMap(ConsumerHealth, (h) => h.check()))).toBe(
        true
      );
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE profile_picture_assets IN ACCESS EXCLUSIVE MODE');
      await (await tester.nats.getJsClient()).publish(
        'profile.updated',
        JSON.stringify({
          eventId: 'blocked-delivery',
          eventType: 'profile.updated',
          timestamp: '2026-01-01T00:00:00.000Z',
          profile: {
            id: 'profile-blocked',
            displayName: 'Blocked',
            handle: 'blocked',
            claimGeneration: 1,
            biographyMarkdown: '',
            pictureAssetId: 'picture-blocked',
            version: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          change: {
            type: 'picture-changed',
            before: null,
            after: 'picture-blocked',
            source: 'upload',
            asset: {
              id: 'picture-blocked',
              storageBucket: 'pictures',
              storageKey: 'blocked.webp',
              mimeType: 'image/webp',
              width: 256,
              height: 256,
              fileSizeBytes: 500,
            },
          },
        })
      );
      await expect
        .poll(async () => {
          const { rows } = await observer.query(
            `SELECT count(*)::int AS count FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'insert into "profile_picture_assets"%'`
          );
          return rows[0]?.count;
        })
        .toBe(1);
      const started = Date.now();
      await consumer.dispose();
      expect(Date.now() - started).toBeLessThan(1500);
      const manager = await (await tester.nats.getConnection()).jetstreamManager();
      expect(
        (await manager.consumers.info('PROFILE', 'media-profile-picture-snapshots')).ack_floor
          .stream_seq
      ).toBe(0);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      await blocker.end();
      await consumer.dispose().catch(() => undefined);
      await tester.destroy();
    }
  });

  it('projects late asset metadata without rolling back a newer profile snapshot', async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const projection = yield* CatalogProjection;
        const catalog = yield* Catalog;
        const current: ProjectionInput = {
          kind: 'profile',
          occurrence: { source: 'users', id: 'profile-v3' },
          occurredAt: '2026-01-03T00:00:00.000Z',
          profile: {
            id: 'profile-one',
            version: 3,
            pictureId: 'picture-new',
            updatedAt: '2026-01-03T00:00:00.000Z',
          },
        };
        yield* projection.accept(current);
        expect(yield* catalog.findCurrentPicture('picture-new')).toBeNull();
        yield* projection.accept({
          ...current,
          occurrence: { source: 'users', id: 'profile-v2' },
          profile: { ...current.profile, version: 2 },
          asset: {
            id: 'picture-new',
            storageBucket: 'pictures',
            storageKey: 'new',
            mimeType: 'image/webp',
            width: 256,
            height: 256,
            fileSizeBytes: 100,
            createdAt: '2026-01-02T00:00:00.000Z',
          },
        });
        expect(yield* catalog.findCurrentPicture('picture-new')).toMatchObject({
          storageKey: 'new',
        });
        yield* projection.accept({
          ...current,
          occurrence: { source: 'users', id: 'profile-v1' },
          profile: { ...current.profile, version: 1, pictureId: 'picture-old' },
          asset: {
            id: 'picture-old',
            storageBucket: 'pictures',
            storageKey: 'old',
            mimeType: 'image/webp',
            width: 256,
            height: 256,
            fileSizeBytes: 100,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        });
        expect(yield* catalog.findCurrentPicture('picture-old')).toBeNull();
        expect(yield* catalog.findCurrentPicture('picture-new')).toMatchObject({
          storageKey: 'new',
        });
        yield* projection.accept({
          ...current,
          occurrence: { source: 'users', id: 'profile-v4' },
          profile: { ...current.profile, version: 4, pictureId: null },
        });
        expect(yield* catalog.findCurrentPicture('picture-new')).toBeNull();
        yield* projection.accept(current);
        expect(yield* catalog.findCurrentPicture('picture-new')).toBeNull();
      })
    );
  });

  it('rolls back the processed occurrence when persistence fails so the input can be retried', async () => {
    const invalid: ProjectionInput = {
      ...profileUpdate,
      asset: { ...profileUpdate.asset, width: 2147483648 },
    };
    const failure = await runtime.runPromise(
      Effect.gen(function* () {
        const projection = yield* CatalogProjection;
        return yield* projection.accept(invalid).pipe(Effect.flip);
      })
    );
    expect(failure._tag).toBe('CatalogFailure');
    await runtime.runPromise(
      Effect.gen(function* () {
        const catalog = yield* Catalog;
        expect(yield* catalog.findCurrentPicture('picture-1')).toBeNull();
        const projection = yield* CatalogProjection;
        yield* projection.accept(profileUpdate);
        expect(yield* catalog.findCurrentPicture('picture-1')).toMatchObject({
          storageKey: 'picture-1.webp',
        });
      })
    );
  });
});
