import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import { pictureStoreLayer } from '../src/adapters/pictures/index.js';
import { PictureStore, type StoredPicture } from '../src/capabilities/pictures/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const migrations = join(dirname(fileURLToPath(import.meta.url)), '../drizzle');
describe('Picture persistence adapter', drivenAdapterIntegrationTests, () => {
  let container: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<PictureStore, unknown>;
  const now = new Date('2030-01-01T00:00:00Z');
  let asset: StoredPicture & { createdAt: Date } = {
    id: 'pic_candidate',
    profileId: 'owner',
    mimeType: 'image/webp',
    width: 2,
    height: 3,
    fileSizeBytes: 42,
    createdAt: now,
    expiresAt: new Date('2030-01-08T00:00:00Z'),
  };
  const run = <A>(operation: (store: PictureStore) => Effect.Effect<A, unknown>) =>
    runtime.runPromise(Effect.flatMap(PictureStore, operation));
  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    sql = postgres(container.getConnectionUri());
    for (const path of readdirSync(migrations)
      .filter((path) => path.endsWith('.sql'))
      .sort()) {
      await sql.unsafe(readFileSync(join(migrations, path), 'utf8'));
    }
    runtime = ManagedRuntime.make(
      pictureStoreLayer({ bucket: 'pictures' }).pipe(
        Layer.provide(databaseLayer({ databaseUrl: container.getConnectionUri() }))
      )
    );
  });
  beforeEach(async () => {
    await sql`truncate profiles cascade`;
    await sql`insert into profiles (id, display_name, handle) values ('owner','Owner','owner')`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await container?.stop();
  });

  it('requires a finished PUT before a durable candidate becomes staged', async () => {
    asset = { ...(await run((store) => store.createCandidate(asset))), createdAt: now };
    expect(await run((store) => store.available(asset.id))).toBe(false);
    expect(await run((store) => store.beginUpload(asset.id, now))).toBe(true);
    expect(await run((store) => store.finishUpload(asset.id, new Date(now.getTime() + 1000)))).toBe(
      true
    );
    expect(await sql`select state, upload_lease_until from profile_picture_assets`).toEqual([
      { state: 'staged', upload_lease_until: null },
    ]);
    expect(await run((store) => store.finishUpload(asset.id, now))).toBe(false);
  });
  it('marks expired candidates deleting before storage work and never claims a live PUT', async () => {
    const current = new Date();
    asset = {
      ...(await run((store) =>
        store.createCandidate({
          ...asset,
          createdAt: current,
          expiresAt: new Date(current.getTime() + 1000),
        })
      )),
      createdAt: current,
    };
    expect(await run((store) => store.beginUpload(asset.id, current))).toBe(true);
    const cutoff = new Date(current.getTime() + 2000);
    expect(await run((store) => store.claimDeletion(asset.id, cutoff))).toBeNull();
    await run((store) => store.finishUpload(asset.id, current));
    expect(await run((store) => store.claimDeletion(asset.id, cutoff))).toMatchObject({
      id: asset.id,
    });
    expect(await sql`select state from profile_picture_assets`).toEqual([{ state: 'deleting' }]);
    expect(await run((store) => store.finishUpload(asset.id, current))).toBe(false);
    expect(await run((store) => store.claimDeletion(asset.id, cutoff))).toMatchObject({
      id: asset.id,
    });
    expect(await run((store) => store.finishDeletion(asset.id))).toBe(true);
    expect(await run((store) => store.finishDeletion(asset.id))).toBe(false);
  });

  it('preserves active references despite inconsistent asset state and stale sweeps', async () => {
    asset = { ...(await run((store) => store.createCandidate(asset))), createdAt: now };
    await sql`update profile_picture_assets set state = 'retired' where id = ${asset.id}`;
    await sql`update profiles set picture_asset_id = ${asset.id} where id = 'owner'`;
    expect(await run((store) => store.claimDeletion(asset.id, new Date('2040-01-01')))).toBeNull();
    expect(await run((store) => store.available(asset.id))).toBe(false);
    await sql`update profile_picture_assets set state = 'active' where id = ${asset.id}`;
    expect(await run((store) => store.available(asset.id))).toBe(true);
  });
});
