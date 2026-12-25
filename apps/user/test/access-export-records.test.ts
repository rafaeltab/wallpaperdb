import { readdirSync, readFileSync } from 'node:fs';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { profileRecordStoreLayer } from '../src/adapters/access-export/index.js';
import { erasureStoreLayer } from '../src/adapters/erasure/index.js';
import { databaseLayer } from '../src/adapters/database/index.js';
import { profileStoreLayer } from '../src/adapters/profiles/index.js';
import { ProfileRecordStore } from '../src/capabilities/access-export/index.js';
import { ErasureStore } from '../src/capabilities/erasure/index.js';
import { type ProfileMutation, ProfileStore } from '../src/capabilities/profile/index.js';
import { profileRecordStoreContract } from './contracts/access-export-records.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';
import { profilePolicy } from './helpers/profiles.js';

const beforeEverything = new Date('2000-01-01T00:00:00.000Z');
// Later than the wall clock, so the store records exactly this acceptance time.
const at = (minute: number) => new Date(Date.UTC(2040, 0, 1, 0, minute));

describe('PostgreSQL access export records', drivenAdapterIntegrationTests, () => {
  let database: StartedPostgreSqlContainer;
  let sql: ReturnType<typeof postgres>;
  let runtime: ManagedRuntime.ManagedRuntime<
    ProfileStore | ProfileRecordStore | ErasureStore,
    unknown
  >;
  beforeAll(async () => {
    database = await new PostgreSqlContainer('postgres:16-alpine').start();
    const databaseUrl = database.getConnectionUri().replace('localhost', '127.0.0.1');
    sql = postgres(databaseUrl);
    const migrations = new URL('../drizzle/', import.meta.url);
    for (const name of readdirSync(migrations)
      .filter((name) => name.endsWith('.sql'))
      .sort())
      await sql.unsafe(readFileSync(new URL(name, migrations), 'utf8'));
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        profileStoreLayer(profilePolicy),
        profileRecordStoreLayer,
        erasureStoreLayer
      ).pipe(Layer.provide(databaseLayer({ databaseUrl })))
    );
  });
  beforeEach(async () => {
    await sql`truncate table outbox_events, handle_claims, wallpaper_ownership, profiles, profile_erasures cascade`;
  });
  afterAll(async () => {
    await runtime?.dispose();
    await sql?.end();
    await database?.stop();
  });

  const create = (profileId: string, handle: string, now = at(0)) =>
    runtime.runPromise(
      ProfileStore.use((store) =>
        store.create({ profileId, handle, displayName: 'Ada', imageUrl: null, now })
      )
    );
  const change = (profileId: string, now: Date, mutation: ProfileMutation) =>
    runtime.runPromise(
      ProfileStore.use((store) =>
        store.transact({ profileId, now }, () => ({ _tag: 'Change', mutation }))
      )
    );
  const read = async (profileId: string) => {
    const records = await runtime.runPromise(
      ProfileRecordStore.use((store) => store.read(profileId, beforeEverything))
    );
    if (!records) throw new Error('Expected a User who is not erased');
    return records;
  };

  profileRecordStoreContract(async () => ({
    store: await runtime.runPromise(ProfileRecordStore),
    erase: (profileId) =>
      runtime.runPromise(ErasureStore.use((store) => store.begin(profileId, new Date()))),
    create: async (profileId, handle, now) => {
      await create(profileId, handle, now);
    },
    own: async (profileId, wallpaperId) => {
      await sql`insert into wallpaper_ownership (wallpaper_id, profile_id) values (${wallpaperId}, ${profileId})`;
    },
    rename: async (profileId, displayName, now) => {
      await change(profileId, now, { type: 'details', displayName, biographyMarkdown: '' });
    },
  }));

  it('reads the current Profile, its aliases and its event history in occurrence order', async () => {
    await create('user_ada', 'ada');
    await create('user_eve', 'eve');
    await change('user_ada', at(1), {
      type: 'details',
      displayName: 'Grace',
      biographyMarkdown: 'Hello',
    });
    await change('user_ada', at(2), { type: 'handle', handle: 'grace', scheduledAliases: [] });

    const records = await read('user_ada');

    expect(records.profile).toEqual({
      id: 'user_ada',
      displayName: 'Grace',
      handle: 'grace',
      biographyMarkdown: 'Hello',
      version: 3,
      lastHandleChangedAt: at(2),
      createdAt: at(0),
      updatedAt: at(2),
    });
    expect(records.aliases).toEqual([
      { handle: 'ada', createdAt: expect.any(String), expiresAt: null },
    ]);
    expect(records.pictureAssetId).toBeNull();
    expect(
      records.events.map(({ type, occurredAt, change }) => [type, occurredAt, change])
    ).toEqual([
      ['profile.created', at(0).toISOString(), { type: 'created' }],
      [
        'profile.updated',
        at(1).toISOString(),
        {
          type: 'profile-details-changed',
          before: { displayName: 'Ada', biographyMarkdown: '' },
          after: { displayName: 'Grace', biographyMarkdown: 'Hello' },
        },
      ],
      [
        'profile.updated',
        at(2).toISOString(),
        expect.objectContaining({ type: 'handle-changed', before: 'ada', after: 'grace' }),
      ],
    ]);
    expect(records.events.at(-1)?.profile).toMatchObject({ version: 3, handle: 'grace' });
  });

  it('references the picture and strips retired storage fields from pre-upgrade picture events', async () => {
    await create('user_ada', 'ada');
    await sql`update profiles set picture_asset_id = 'picture-1', version = 2 where id = 'user_ada'`;
    const legacyEvent = {
      eventId: 'evt_legacy_picture',
      eventType: 'profile.updated',
      timestamp: at(1).toISOString(),
      change: {
        type: 'picture-changed',
        before: null,
        after: 'picture-1',
        source: 'upload',
        asset: {
          id: 'picture-1',
          mimeType: 'image/webp',
          width: 1,
          height: 2,
          fileSizeBytes: 24,
          storage: { bucket: 'private-bucket', key: 'private-key.webp' },
        },
      },
      profile: {
        id: 'user_ada',
        displayName: 'Ada',
        handle: 'ada',
        claimGeneration: 1,
        aliases: [],
        biographyMarkdown: '',
        pictureAssetId: 'picture-1',
        version: 2,
        createdAt: at(0).toISOString(),
        updatedAt: at(1).toISOString(),
      },
    };
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at) values ('evt_legacy_picture', 'profile.updated', 'user_ada', ${sql.json(legacyEvent)}, ${at(1)})`;

    const records = await read('user_ada');

    expect(records.pictureAssetId).toBe('picture-1');
    expect(records.events.at(-1)?.change).toEqual({
      type: 'picture-changed',
      before: null,
      after: 'picture-1',
      source: 'upload',
      asset: null,
    });
    expect(JSON.stringify(records)).not.toMatch(/private-bucket|private-key/);
  });

  it('orders same-millisecond Profile events by Profile version rather than event ID', async () => {
    await create('user_ada', 'ada', at(0));
    const event = (id: string, version: number, before: string, after: string) => ({
      eventId: id,
      eventType: 'profile.updated',
      timestamp: at(1).toISOString(),
      change: {
        type: 'profile-details-changed',
        before: { displayName: before, biographyMarkdown: '' },
        after: { displayName: after, biographyMarkdown: '' },
      },
      profile: {
        id: 'user_ada',
        displayName: after,
        handle: 'ada',
        claimGeneration: 1,
        aliases: [],
        biographyMarkdown: '',
        pictureAssetId: null,
        version,
        createdAt: at(0).toISOString(),
        updatedAt: at(1).toISOString(),
      },
    });
    // Deliberately give the later version a lexicographically smaller ID in the same millisecond.
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at) values
      ('evt_zzz_v2', 'profile.updated', 'user_ada', ${sql.json(event('evt_zzz_v2', 2, 'Ada', 'Grace'))}, ${at(1)}),
      ('evt_aaa_v3', 'profile.updated', 'user_ada', ${sql.json(event('evt_aaa_v3', 3, 'Grace', 'Lina'))}, ${at(1)})`;

    const records = await read('user_ada');
    expect(records.events.map(({ id }) => id).slice(-2)).toEqual(['evt_zzz_v2', 'evt_aaa_v3']);
  });

  it('fails instead of dropping an event it cannot interpret', async () => {
    await create('user_ada', 'ada');
    await sql`update outbox_events set payload = payload - 'profile'`;
    const failure = await runtime.runPromise(
      ProfileRecordStore.use((store) => store.read('user_ada', beforeEverything)).pipe(Effect.flip)
    );
    expect(failure).toMatchObject({ _tag: 'AccessExportUnavailable', owner: 'user' });
  });
});
