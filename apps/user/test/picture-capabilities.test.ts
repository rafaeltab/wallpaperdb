import { readdirSync, readFileSync } from 'node:fs';
import type { AssetCapabilities } from '@wallpaperdb/events';
import { createNatsContainer } from '@wallpaperdb/testcontainers';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { connect, headers, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import {
  brokerLayer,
  ConsumerHealth,
  eventPublisherLayer,
  eventStoreLayer,
  ownershipConsumerLayer,
} from '../src/adapters/events/index.js';
import { clerkIdentitiesLayer, profileStoreLayer } from '../src/adapters/profiles/index.js';
import { maintenanceLayer, MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import {
  type ProfilePolicy,
  ProfileStore,
  profilesLayer,
} from '../src/capabilities/profile/index.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const limits: AssetCapabilities['limits'] = [
  {
    maxWidth: 7680,
    maxHeight: 7680,
    maxPixels: 33177600,
    maxAnimationFrames: 10000,
    maxAnimationPixels: 50000000,
    maxOutputBytes: 67108864,
    fits: ['inside', 'contain', 'cover', 'fill'],
  },
];

const policy: ProfilePolicy = {
  profileHandleMinLength: 1,
  profileHandleMaxLength: 20,
  profileDisplayNameMaxLength: 80,
  profileBiographyMaxLength: 5000,
  profileRetainedAliasLimit: 3,
  profileEvidenceRetentionDays: 30,
  profilePictureMaxBytes: 5 * 1024 * 1024,
  profilePictureMaxPixels: 16_000_000,
  profilePictureMaxDecodedBytes: 64 * 1024 * 1024,
};

const sdrRow = {
  kind: 'qualified' as const,
  format: 'webp' as const,
  motion: 'static' as const,
  range: 'sdr' as const,
  gamut: 'srgb' as const,
  depth: { kind: 'single' as const, bits: 8 },
  alpha: 'opaque' as const,
  coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
};

const hdrRow = (motion: 'static' | 'animated', gamut: 'p3' | 'rec2020') => ({
  kind: 'qualified' as const,
  format: 'avif' as const,
  motion,
  range: 'hdr' as const,
  gamut,
  depth: { kind: 'single' as const, bits: 10 },
  alpha: 'opaque' as const,
  coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
});

function capabilitiesEvent(
  id: string,
  data: AssetCapabilities,
  extra: Readonly<Record<string, unknown>> = {}
): Readonly<Record<string, unknown>> {
  return {
    specversion: '1.0',
    source: 'https://wallpaperdb/asset',
    id,
    type: 'asset.capabilities',
    time: '2026-01-01T00:00:00.000Z',
    datacontenttype: 'application/json',
    data,
    ...extra,
  };
}

function pictureSnapshot(
  assetId: string,
  revision: string,
  capabilities: AssetCapabilities['capabilities'],
  terminal = false
): AssetCapabilities {
  return {
    assetId,
    revision,
    terminal,
    nativeCoverage: terminal ? [] : [{ width: 512, height: 512 }],
    limits: terminal ? [] : limits,
    capabilities: terminal ? [] : capabilities,
  };
}

describe('User Asset capabilities projection', drivenAdapterIntegrationTests, () => {
  let database: StartedPostgreSqlContainer;
  let nats: Awaited<ReturnType<typeof createNatsContainer>>;
  let sql: postgres.Sql;
  let connection: NatsConnection;
  let runtime: ManagedRuntime.ManagedRuntime<
    ProfileStore | MaintenanceStore | ConsumerHealth,
    unknown
  >;

  beforeAll(async () => {
    [database, nats] = await Promise.all([
      new PostgreSqlContainer('postgres:16-alpine').start(),
      createNatsContainer(),
    ]);
    sql = postgres(database.getConnectionUri());
    const directory = new URL('../drizzle/', import.meta.url);
    for (const name of readdirSync(directory)
      .filter((name) => name.endsWith('.sql'))
      .sort())
      await sql.unsafe(readFileSync(new URL(name, directory), 'utf8'));
    connection = await connect({ servers: nats.getConnectionUrl() });
    const manager = await connection.jetstreamManager();
    await manager.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await manager.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    await manager.streams.add({ name: 'ASSET', subjects: ['asset.capabilities'] });

    const db = databaseLayer({ databaseUrl: database.getConnectionUri() });
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-capabilities-test',
      retryDelayMs: 10,
      shutdownTimeoutMs: 200,
    };
    const broker = brokerLayer(options);
    const profiles = profileStoreLayer(policy).pipe(Layer.provide(db));
    const store = eventStoreLayer().pipe(Layer.provide(db));
    const maintenance = maintenanceLayer({ retentionDays: 30 }).pipe(
      Layer.provide(
        Layer.mergeAll(
          profilesLayer(policy).pipe(
            Layer.provide(Layer.merge(profiles, clerkIdentitiesLayer({})))
          ),
          store,
          eventPublisherLayer({ pictureBucket: 'profile-pictures' }).pipe(
            Layer.provide(Layer.merge(db, broker))
          )
        )
      )
    );
    const consumer = ownershipConsumerLayer(options).pipe(
      Layer.provide(Layer.merge(maintenance, broker))
    );
    runtime = ManagedRuntime.make(Layer.mergeAll(profiles, store, consumer));
    expect(
      await runtime.runPromise(Effect.flatMap(ConsumerHealth, (health) => health.check()))
    ).toBe(true);
  });

  beforeEach(async () => {
    await sql`truncate picture_asset_capabilities, outbox_events, wallpaper_ownership, handle_claims, profiles cascade`;
    const manager = await connection.jetstreamManager();
    await manager.streams.purge('USER_QUARANTINE').catch((error) => {
      if (error.code !== '404') throw error;
    });
  });

  afterAll(async () => {
    await runtime?.dispose();
    await connection?.close();
    await sql?.end();
    await nats?.stop();
    await database?.stop();
  });

  const readOwner = (id: string) =>
    runtime.runPromise(
      Effect.flatMap(ProfileStore, (store) => store.read(id, new Date('2026-01-01T00:00:00Z')))
    );

  async function publishAndWaitAck(payload: string, msgHeaders?: ReturnType<typeof headers>) {
    const ack = await connection
      .jetstream()
      .publish('asset.capabilities', payload, msgHeaders ? { headers: msgHeaders } : undefined);
    const manager = await connection.jetstreamManager();
    await expect
      .poll(
        async () =>
          (await manager.consumers.info('ASSET', 'user-asset-capabilities')).ack_floor.stream_seq
      )
      .toBeGreaterThanOrEqual(ack.seq);
  }

  it('projects still HDR facts monotonically, ignores stale revisions, and clears HDR on SDR replacement', async () => {
    await sql`
      INSERT INTO profiles (id, display_name, handle, picture_asset_id)
      VALUES ('owner_1', 'Ada', 'ada', 'asset_hdr_1')
    `;
    expect((await readOwner('owner_1'))?.pictureHdr).toBeUndefined();

    await publishAndWaitAck(
      JSON.stringify(
        capabilitiesEvent(
          'cap-2',
          pictureSnapshot('asset_hdr_1', '2', [sdrRow, hdrRow('static', 'rec2020')]),
          { correlationid: 'corr-1', causationid: 'cause-1' }
        )
      )
    );
    expect((await readOwner('owner_1'))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'rec2020',
    });

    await publishAndWaitAck(
      JSON.stringify(
        capabilitiesEvent(
          'cap-1',
          pictureSnapshot('asset_hdr_1', '1', [sdrRow, hdrRow('static', 'p3')])
        )
      )
    );
    expect((await readOwner('owner_1'))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'rec2020',
    });

    await publishAndWaitAck(
      JSON.stringify(capabilitiesEvent('cap-3', pictureSnapshot('asset_hdr_1', '3', [sdrRow])))
    );
    expect((await readOwner('owner_1'))?.pictureHdr).toBeUndefined();
  });

  it('keeps animated motion when animated HDR is qualified and omits HDR when only a still frame is qualified', async () => {
    await sql`
      INSERT INTO profiles (id, display_name, handle, picture_asset_id)
      VALUES ('owner_2', 'Grace', 'grace', 'asset_anim_1')
    `;
    await publishAndWaitAck(
      JSON.stringify(
        capabilitiesEvent(
          'cap-anim-1',
          pictureSnapshot('asset_anim_1', '1', [
            sdrRow,
            hdrRow('static', 'p3'),
            hdrRow('animated', 'p3'),
          ])
        )
      )
    );
    expect((await readOwner('owner_2'))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'animated',
      gamut: 'p3',
    });

    await publishAndWaitAck(
      JSON.stringify(
        capabilitiesEvent(
          'cap-anim-2',
          pictureSnapshot('asset_anim_1', '2', [
            {
              kind: 'original-only',
              format: 'avif',
              motion: 'animated',
              range: 'hdr',
              gamut: 'p3',
              depth: { kind: 'single', bits: 10 },
              alpha: 'opaque',
              coverage: [{ nativeIndex: 0, limitsIndex: null }],
            },
            hdrRow('static', 'p3'),
          ])
        )
      )
    );
    expect((await readOwner('owner_2'))?.pictureHdr).toBeUndefined();
  });

  it('clears HDR on terminal snapshots and ignores later revisions', async () => {
    await sql`
      INSERT INTO profiles (id, display_name, handle, picture_asset_id)
      VALUES ('owner_3', 'Alan', 'alan', 'asset_term_1')
    `;
    await runtime.runPromise(
      Effect.flatMap(MaintenanceStore, (store) =>
        store.recordAssetCapabilities({
          assetId: 'asset_term_1',
          revision: 4n,
          terminal: false,
          hdr: { format: 'avif', motion: 'static', gamut: 'p3' },
        })
      )
    );
    expect((await readOwner('owner_3'))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'p3',
    });

    await publishAndWaitAck(
      JSON.stringify(capabilitiesEvent('cap-term', pictureSnapshot('asset_term_1', '5', [], true)))
    );
    expect((await readOwner('owner_3'))?.pictureHdr).toBeUndefined();

    await runtime.runPromise(
      Effect.flatMap(MaintenanceStore, (store) =>
        store.recordAssetCapabilities({
          assetId: 'asset_term_1',
          revision: 6n,
          terminal: false,
          hdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
        })
      )
    );
    expect((await readOwner('owner_3'))?.pictureHdr).toBeUndefined();
  });

  it('quarantines malformed, schema-invalid, and header-mismatched capability messages', async () => {
    const manager = await connection.jetstreamManager();
    await publishAndWaitAck('{not-json');
    await publishAndWaitAck(JSON.stringify({ specversion: '1.0' }));
    const conflicting = headers();
    conflicting.set('ce-id', 'other-id');
    await publishAndWaitAck(
      JSON.stringify(capabilitiesEvent('cap-bad-hdr', pictureSnapshot('asset_bad', '1', []))),
      conflicting
    );
    expect((await manager.streams.info('USER_QUARANTINE')).state.messages).toBe(3);
  });

  it('enforces native persistence constraints on picture_asset_capabilities', async () => {
    await expect(
      sql`INSERT INTO picture_asset_capabilities (asset_id, revision, terminal) VALUES ('bad_rev', 0, false)`
    ).rejects.toThrow();
    await expect(
      sql`INSERT INTO picture_asset_capabilities (asset_id, revision, terminal, hdr_format) VALUES ('bad_tuple', 1, false, 'avif')`
    ).rejects.toThrow();
    await expect(
      sql`INSERT INTO picture_asset_capabilities (asset_id, revision, terminal, hdr_format, hdr_motion, hdr_gamut) VALUES ('bad_term', 1, true, 'avif', 'static', 'p3')`
    ).rejects.toThrow();
    await expect(
      sql`INSERT INTO picture_asset_capabilities (asset_id, revision, terminal, hdr_format, hdr_motion, hdr_gamut) VALUES ('bad_fmt', 1, false, 'gif', 'static', 'srgb')`
    ).rejects.toThrow();
  });
});
