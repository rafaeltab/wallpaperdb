import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { ManagedRuntime } from 'effect';
import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CatalogPostgresLayer } from '../src/adapters/catalog/index.js';
import { CatalogHealth, CatalogProjection } from '../src/capabilities/catalog/index.js';
import { Catalog } from '../src/capabilities/delivery/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const timestamp = '2026-09-24T10:00:00.000Z';
describe('Catalog logical asset locations', drivenAdapterIntegrationTests, () => {
  let postgres: Awaited<ReturnType<PostgreSqlContainer['start']>>;
  let database: Client;
  let runtime: ManagedRuntime.ManagedRuntime<Catalog | CatalogProjection | CatalogHealth, unknown>;
  beforeAll(async () => {
    postgres = await new PostgreSqlContainer('postgres:16-alpine').start();
    // Await the fixture socket closing before stopping PostgreSQL in teardown.
    database = new Client({ connectionString: postgres.getConnectionUri() });
    await database.connect();
    await migrate(drizzle(database), { migrationsFolder: './drizzle' });
    runtime = ManagedRuntime.make(
      CatalogPostgresLayer({
        databaseUrl: postgres.getConnectionUri(),
        assetBuckets: { profilePictures: 'private-pictures' },
      })
    );
  });
  beforeEach(async () => {
    await database.query(
      'TRUNCATE catalog_processed, profile_picture_assets, profile_picture_heads'
    );
  });
  afterAll(async () => {
    await runtime?.dispose();
    await database?.end();
    await postgres?.stop();
  });

  it('maps Profile pictures to their configured bucket and reports catalog health', async () => {
    await runtime.runPromise(
      CatalogProjection.use((catalog) =>
        catalog.accept({
          kind: 'profile',
          occurrence: { source: 'user', id: 'picture' },
          occurredAt: timestamp,
          profile: {
            id: 'profile_owner',
            version: 1,
            pictureId: 'pic_current',
            updatedAt: timestamp,
          },
          asset: {
            id: 'pic_current',
            reference: { owner: 'user', id: 'pic_current' },
            mimeType: 'image/webp',
            width: 256,
            height: 256,
            fileSizeBytes: 100,
            createdAt: timestamp,
          },
        })
      )
    );
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture('pic_current')))
    ).toMatchObject({
      storageBucket: 'private-pictures',
      storageKey: 'profile_owner/pic_current.webp',
    });
    expect(await runtime.runPromise(CatalogHealth.use((health) => health.check))).toBe(true);
  });

  it('rejects mismatched picture identity before accepting its occurrence', async () => {
    const picture = {
      id: 'pic_identity',
      reference: { owner: 'user' as const, id: 'pic_other' },
      mimeType: 'image/webp',
      width: 256,
      height: 256,
      fileSizeBytes: 100,
      createdAt: timestamp,
    };
    const event = {
      kind: 'profile' as const,
      occurrence: { source: 'user', id: 'identity' },
      occurredAt: timestamp,
      profile: {
        id: 'profile_owner',
        version: 1,
        pictureId: picture.id,
        updatedAt: timestamp,
      },
      asset: picture,
    };
    await expect(
      runtime.runPromise(CatalogProjection.use((catalog) => catalog.accept(event)))
    ).rejects.toMatchObject({ _tag: 'CatalogFailure' });
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture(picture.id)))
    ).toBeNull();
    await runtime.runPromise(
      CatalogProjection.use((catalog) =>
        catalog.accept({
          ...event,
          asset: { ...picture, reference: { ...picture.reference, id: picture.id } },
        })
      )
    );
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture(picture.id)))
    ).toMatchObject({
      storageBucket: 'private-pictures',
      storageKey: 'profile_owner/pic_identity.webp',
    });
  });

  it('preserves retained picture coordinates instead of applying the current storage layout', async () => {
    const event = {
      kind: 'profile' as const,
      occurrence: { source: 'legacy', id: 'legacy-picture' },
      occurredAt: timestamp,
      profile: {
        id: 'profile_legacy',
        version: 1,
        pictureId: 'pic_legacy',
        updatedAt: timestamp,
      },
      asset: {
        id: 'pic_legacy',
        storageBucket: 'historical-pictures',
        storageKey: 'custom/old-picture.webp',
        mimeType: 'image/webp',
        width: 256,
        height: 256,
        fileSizeBytes: 40,
        createdAt: timestamp,
      },
    };
    await runtime.runPromise(CatalogProjection.use((catalog) => catalog.accept(event)));
    await runtime.runPromise(CatalogProjection.use((catalog) => catalog.accept(event)));
    expect(
      await runtime.runPromise(Catalog.use((catalog) => catalog.findCurrentPicture('pic_legacy')))
    ).toMatchObject({
      storageBucket: 'historical-pictures',
      storageKey: 'custom/old-picture.webp',
    });
  });
});
