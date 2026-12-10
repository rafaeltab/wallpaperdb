import { readFileSync, readdirSync } from 'node:fs';
import { inspect } from 'node:util';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createNatsContainer } from '@wallpaperdb/testcontainers';
import { resolveProfilePictureAsset } from '@wallpaperdb/asset-core/assets';
import { Deferred, Effect, Layer, Logger, ManagedRuntime } from 'effect';
import { connect, DiscardPolicy, headers, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { databaseLayer } from '../src/adapters/database/index.js';
import {
  brokerLayer,
  eventPublisherLayer,
  eventStoreLayer,
  ConsumerHealth,
  ownershipConsumerLayer,
} from '../src/adapters/events/index.js';
import {
  Maintenance,
  MaintenanceFailure,
  MaintenanceStore,
  ProfileEvents,
} from '../src/capabilities/maintenance/index.js';
import { drivenAdapterIntegrationTests, drivingAdapterIntegrationTests } from './helpers/tags.js';

let database: StartedPostgreSqlContainer;
let nats: Awaited<ReturnType<typeof createNatsContainer>>;
let connection: NatsConnection;
let sql: ReturnType<typeof postgres>;
const occurred = '2030-01-01T00:00:00.000Z';
function profileEvent(id: string) {
  return {
    eventId: id,
    eventType: 'profile.created',
    timestamp: occurred,
    change: { type: 'created' },
    profile: {
      id: 'user_1',
      displayName: 'Owner',
      handle: 'owner',
      biographyMarkdown: '',
      pictureAssetId: null,
      claimGeneration: 1,
      aliases: [],
      version: 1,
      createdAt: occurred,
      updatedAt: occurred,
    },
  };
}
function wallpaperEvent(id: string) {
  return {
    eventId: id,
    eventType: 'wallpaper.uploaded',
    timestamp: occurred,
    wallpaper: {
      id: `wp_${id}`,
      userId: 'owner-before-profile',
      fileType: 'image',
      mimeType: 'image/png',
      fileSizeBytes: 8,
      width: 2,
      height: 2,
      aspectRatio: 1,
      storageBucket: 'wallpapers',
      storageKey: 'private-key',
      originalFilename: 'wallpaper.png',
      uploadedAt: occurred,
    },
  };
}
function pictureEvent(id: string) {
  const asset = {
    id: `picture_${id}`,
    storageBucket: 'profile-pictures',
    storageKey: `user_1/picture_${id}.webp`,
    mimeType: 'image/webp',
    width: 1280,
    height: 720,
    fileSizeBytes: 123,
  };
  const created = profileEvent(id);
  return {
    ...created,
    eventType: 'profile.updated',
    change: { type: 'picture-changed', before: null, after: asset.id, source: 'upload', asset },
    profile: { ...created.profile, pictureAssetId: asset.id, version: 2 },
  };
}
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
});
beforeEach(async () => {
  await sql`truncate outbox_events, wallpaper_ownership, handle_claims, profiles cascade`;
  const manager = await connection.jetstreamManager();
  await manager.streams.purge('PROFILE');
  await manager.streams.purge('USER_QUARANTINE').catch((error) => {
    if (error.code !== '404') throw error;
  });
});
afterAll(async () => {
  await connection?.close();
  await sql?.end();
  await nats?.stop();
  await database?.stop();
});
function adapters(pictureBucket = 'profile-pictures') {
  const options = {
    url: nats.getConnectionUrl(),
    stream: 'WALLPAPER',
    serviceName: 'user-contract',
  };
  return Layer.mergeAll(
    eventStoreLayer(),
    eventPublisherLayer({
      ...options,
      pictureBucket,
    })
  ).pipe(
    Layer.provide(brokerLayer(options)),
    Layer.provide(databaseLayer({ databaseUrl: database.getConnectionUri() }))
  );
}
it(
  'publishes retained picture outboxes with a stable logical reference and no storage coordinates',
  drivenAdapterIntegrationTests,
  async () => {
    const payload = pictureEvent('picture-publication');
    const asset = payload.change.asset;
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values (${payload.eventId}, 'profile.updated', 'user_1', ${sql.json(payload)}, ${occurred})`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      const publish = ProfileEvents.use((events) => events.publish(payload.eventId));
      await runtime.runPromise(publish);
      await runtime.runPromise(publish);
      const manager = await connection.jetstreamManager();
      expect((await manager.streams.info('PROFILE')).state.messages).toBe(1);
      const stored = await manager.streams.getMessage('PROFILE', {
        last_by_subj: 'profile.updated',
      });
      const published = JSON.parse(new TextDecoder().decode(stored.data));
      expect(published.change.asset).toEqual({
        id: asset.id,
        reference: { owner: 'user', id: asset.id },
        mimeType: asset.mimeType,
        width: asset.width,
        height: asset.height,
        fileSizeBytes: asset.fileSizeBytes,
      });
      expect(published.eventId).toBe(payload.eventId);
      expect(stored.header.get('ce-id')).toBe(payload.eventId);
      expect(
        resolveProfilePictureAsset(
          { owner: 'user', id: asset.id },
          payload.profile.id,
          'profile-pictures'
        )
      ).toEqual({ bucket: asset.storageBucket, key: asset.storageKey });
      expect(await sql`select payload, published_at from outbox_events`).toEqual([
        { payload, published_at: null },
      ]);
    } finally {
      await runtime.dispose();
    }
  }
);
it.each(['bucket', 'key'])(
  'leaves picture events unpublished when the recorded %s would be remapped',
  drivenAdapterIntegrationTests,
  async (field) => {
    const payload = pictureEvent(`picture-path-failure-${field}`);
    if (field === 'key') payload.change.asset.storageKey = 'historical/private-path.webp';
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values (${payload.eventId}, 'profile.updated', 'user_1', ${sql.json(payload)}, ${occurred})`;
    const runtime = ManagedRuntime.make(
      adapters(field === 'bucket' ? 'different-picture-bucket' : 'profile-pictures')
    );
    try {
      expect(
        await runtime.runPromise(
          ProfileEvents.use((events) => events.publish(payload.eventId)).pipe(Effect.flip)
        )
      ).toMatchObject({ _tag: 'MaintenanceFailure', operation: 'validate-picture-asset' });
      expect(
        (await (await connection.jetstreamManager()).streams.info('PROFILE')).state.messages
      ).toBe(0);
      expect(await sql`select published_at from outbox_events`).toEqual([{ published_at: null }]);
    } finally {
      await runtime.dispose();
    }
  }
);
it(
  'publishes an already logical picture outbox without resolving storage externally',
  drivenAdapterIntegrationTests,
  async () => {
    const privateEvent = pictureEvent('logical-picture-publication');
    const storedAsset = privateEvent.change.asset;
    const asset = {
      id: storedAsset.id,
      mimeType: storedAsset.mimeType,
      width: storedAsset.width,
      height: storedAsset.height,
      fileSizeBytes: storedAsset.fileSizeBytes,
    };
    const payload = {
      ...privateEvent,
      change: {
        ...privateEvent.change,
        asset: { ...asset, reference: { owner: 'user', id: asset.id } },
      },
    };
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values (${payload.eventId}, 'profile.updated', 'user_1', ${sql.json(payload)}, ${occurred})`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      await runtime.runPromise(ProfileEvents.use((events) => events.publish(payload.eventId)));
      const published = await (await connection.jetstreamManager()).streams.getMessage('PROFILE', {
        last_by_subj: 'profile.updated',
      });
      expect(JSON.parse(new TextDecoder().decode(published.data))).toEqual(payload);
      expect(published.header.get('ce-id')).toBe(payload.eventId);
    } finally {
      await runtime.dispose();
    }
  }
);
it(
  'retains SQLSTATE without disclosing vendor diagnostics when recording publication fails',
  drivenAdapterIntegrationTests,
  async () => {
    const payload = profileEvent('event-diagnostic');
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values (${payload.eventId}, 'profile.created', 'user_1', ${sql.json(payload)}, ${occurred})`;
    await sql.unsafe(
      `create function reject_publication() returns trigger language plpgsql as $$ begin raise exception 'private-event-diagnostic-marker'; end $$`
    );
    await sql.unsafe(
      `create trigger reject_publication before update on outbox_events for each row execute function reject_publication()`
    );
    const runtime = ManagedRuntime.make(
      eventStoreLayer().pipe(
        Layer.provide(databaseLayer({ databaseUrl: database.getConnectionUri() }))
      )
    );
    const logs: unknown[] = [];
    try {
      const failure = await runtime.runPromise(
        MaintenanceStore.use((store) =>
          store.markPublished(payload.eventId, new Date(occurred))
        ).pipe(
          Effect.flip,
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                logs.push(message);
              }),
            ])
          )
        )
      );
      expect(logs).toHaveLength(1);
      expect(inspect(logs, { depth: null })).not.toContain('private-event-diagnostic-marker');
      expect(inspect(failure, { depth: null })).not.toContain('private-event-diagnostic-marker');
      expect(failure).toMatchObject({
        _tag: 'MaintenanceFailure',
        operation: 'mark-published',
        cause: { sqlState: 'P0001' },
      });
      expect(await sql`select published_at from outbox_events`).toEqual([{ published_at: null }]);
    } finally {
      await runtime.dispose();
      await sql.unsafe(
        'drop trigger reject_publication on outbox_events; drop function reject_publication()'
      );
    }
  }
);
it(
  'publishes the original occurrence and leaves completion separate from acknowledged broker storage',
  drivenAdapterIntegrationTests,
  async () => {
    const payload = profileEvent('event-publication');
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values (${payload.eventId}, 'profile.created', 'user_1', ${sql.json(payload)}, ${occurred})`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      const publish = Effect.flatMap(ProfileEvents, (events) =>
        events.publish('event-publication')
      );
      await runtime.runPromise(publish);
      await runtime.runPromise(publish);
      expect(await sql`select published_at from outbox_events`).toEqual([{ published_at: null }]);
      const manager = await connection.jetstreamManager();
      expect((await manager.streams.info('PROFILE')).state.messages).toBe(1);
      const stored = await manager.streams.getMessage('PROFILE', {
        last_by_subj: 'profile.created',
      });
      expect(stored.header.get('ce-source')).toBe('https://wallpaperdb/user');
      expect(stored.header.get('ce-id')).toBe('event-publication');
      expect(stored.header.get('ce-specversion')).toBe('1.0');
      expect(JSON.parse(new TextDecoder().decode(stored.data))).toEqual(payload);
      await runtime.runPromise(
        Effect.flatMap(MaintenanceStore, (store) =>
          store.markPublished('event-publication', new Date(occurred))
        )
      );
      expect(
        await runtime.runPromise(Effect.flatMap(MaintenanceStore, (store) => store.pendingEvents()))
      ).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'publishes legacy creation and typed updates, carries persisted trace context, and ignores other subjects',
  drivenAdapterIntegrationTests,
  async () => {
    const created = profileEvent('legacy');
    const { change: _change, ...legacy } = created;
    const updated = {
      ...profileEvent('updated'),
      eventType: 'profile.updated',
      change: { type: 'display-name-changed', before: 'Owner', after: 'Changed' },
      profile: { ...created.profile, displayName: 'Changed', version: 2 },
    };
    const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at, trace_parent, trace_state) values
    ('legacy', 'profile.created', 'user_1', ${sql.json(legacy)}, ${occurred}, null, null),
    ('updated', 'profile.updated', 'user_1', ${sql.json(updated)}, ${occurred}, ${traceparent}, 'vendor=state'),
    ('unrelated', 'wallpaper.uploaded', 'user_1', '{}'::jsonb, ${occurred}, null, null)`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      expect(
        (
          await runtime.runPromise(
            Effect.flatMap(MaintenanceStore, (store) => store.pendingEvents())
          )
        ).map((row) => row.id)
      ).toEqual(['legacy', 'updated']);
      await runtime.runPromise(Effect.flatMap(ProfileEvents, (events) => events.publish('legacy')));
      await runtime.runPromise(
        Effect.flatMap(ProfileEvents, (events) => events.publish('updated'))
      );
      const manager = await connection.jetstreamManager();
      const first = await manager.streams.getMessage('PROFILE', {
        last_by_subj: 'profile.created',
      });
      expect(JSON.parse(new TextDecoder().decode(first.data))).toEqual(created);
      const second = await manager.streams.getMessage('PROFILE', {
        last_by_subj: 'profile.updated',
      });
      expect(JSON.parse(new TextDecoder().decode(second.data))).toEqual(updated);
      expect(second.header.get('traceparent')).toBe(traceparent);
      expect(second.header.get('tracestate')).toBe('vendor=state');
      expect(second.header.get('Nats-Msg-Id')).toBe('["https://wallpaperdb/user","updated"]');
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'retains corrupt recorded events instead of publishing a different identity or owner',
  drivenAdapterIntegrationTests,
  async () => {
    const event = profileEvent('bad');
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at)
    values ('bad', 'profile.created', 'another-owner', ${sql.json(event)}, ${occurred})`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      const result = await runtime.runPromise(
        Effect.flatMap(ProfileEvents, (events) => events.publish('bad')).pipe(Effect.result)
      );
      expect(result._tag).toBe('Failure');
      expect(
        (await (await connection.jetstreamManager()).streams.info('PROFILE')).state.messages
      ).toBe(0);
      expect(await sql`select published_at from outbox_events`).toEqual([{ published_at: null }]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'expires only acknowledged Profile evidence at the exact cutoff and preserves current data and unacknowledged events',
  drivenAdapterIntegrationTests,
  async () => {
    await sql`insert into profiles (id, display_name, handle) values ('retention-owner', 'Current owner', 'retention-owner')`;
    await sql`insert into handle_claims (handle, profile_id, kind) values ('retention-owner', 'retention-owner', 'profile'), ('retained-alias', 'retention-owner', 'alias')`;
    const currentProfiles = await sql`select * from profiles`;
    const currentClaims = await sql`select * from handle_claims order by handle`;
    await sql`insert into outbox_events (id, subject, aggregate_id, payload, created_at, published_at) values
    ('old-acknowledged', 'profile.created', 'user_1', '{}'::jsonb, '2030-01-01', '2030-01-01'),
    ('old-pending', 'profile.updated', 'user_1', '{}'::jsonb, '2030-01-01', null),
    ('new-acknowledged', 'profile.created', 'user_1', '{}'::jsonb, '2030-01-02', '2030-01-02'),
    ('unrelated', 'wallpaper.uploaded', 'user_1', '{}'::jsonb, '2030-01-01', '2030-01-01')`;
    const runtime = ManagedRuntime.make(adapters());
    try {
      expect(
        await runtime.runPromise(
          Effect.flatMap(MaintenanceStore, (store) =>
            store.expiredEvents(new Date('2029-12-31T23:59:59.999Z'))
          )
        )
      ).toEqual([]);
      expect(
        await runtime.runPromise(
          Effect.flatMap(MaintenanceStore, (store) => store.expiredEvents(new Date(occurred)))
        )
      ).toEqual([{ id: 'old-acknowledged', createdAt: new Date(occurred) }]);
      for (const id of ['old-acknowledged', 'old-pending', 'new-acknowledged', 'unrelated']) {
        expect(
          await runtime.runPromise(
            Effect.flatMap(MaintenanceStore, (store) =>
              store.deleteExpiredEvent(id, new Date(occurred))
            )
          )
        ).toBe(id === 'old-acknowledged');
      }
      expect((await sql`select id from outbox_events order by id`).map((row) => row.id)).toEqual([
        'new-acknowledged',
        'old-pending',
        'unrelated',
      ]);
      expect(await sql`select * from profiles`).toEqual(currentProfiles);
      expect(await sql`select * from handle_claims order by handle`).toEqual(currentClaims);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'keeps the first recorded wallpaper owner across replay before Profile creation',
  drivenAdapterIntegrationTests,
  async () => {
    const runtime = ManagedRuntime.make(adapters());
    try {
      const accept = (profileId: string) =>
        Effect.flatMap(MaintenanceStore, (store) =>
          store.recordWallpaperOwnership({ wallpaperId: 'wp_1', profileId })
        );
      await runtime.runPromise(accept('first-owner'));
      await Promise.all([
        runtime.runPromise(accept('second-owner')),
        runtime.runPromise(accept('first-owner')),
      ]);
      expect(await sql`select wallpaper_id, profile_id from wallpaper_ownership`).toEqual([
        { wallpaper_id: 'wp_1', profile_id: 'first-owner' },
      ]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'accepts validated ownership facts through a durable consumer and acknowledges only completed projection',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-consumer-contract',
      retryDelayMs: 10,
      shutdownTimeoutMs: 200,
    };
    const accepted: string[] = [];
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: (ownership) =>
              Effect.sync(() => {
                accepted.push(ownership.wallpaperId);
              }),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    try {
      expect(
        await runtime.runPromise(Effect.flatMap(ConsumerHealth, (health) => health.check()))
      ).toBe(true);
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('first')));
      await expect.poll(() => accepted).toEqual(['wp_first']);
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).num_ack_pending
        )
        .toBe(0);
      expect(
        (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).config.max_deliver
      ).toBe(-1);
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'quarantines invalid messages and exhausted projection failures after three delayed attempts',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-consumer-contract',
      retryDelayMs: 30,
      shutdownTimeoutMs: 200,
    };
    const attempts: number[] = [];
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: () =>
              Effect.suspend(() => {
                attempts.push(Date.now());
                return Effect.fail(
                  new MaintenanceFailure({ operation: 'project', cause: 'offline' })
                );
              }),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('exhausted')));
      await connection.jetstream().publish('wallpaper.uploaded', 'malformed-json');
      await expect
        .poll(async () => (await manager.streams.info('USER_QUARANTINE')).state.messages, {
          timeout: 3000,
        })
        .toBe(2);
      expect(attempts).toHaveLength(3);
      expect((attempts[1] ?? 0) - (attempts[0] ?? 0)).toBeGreaterThanOrEqual(25);
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).num_ack_pending
        )
        .toBe(0);
      const recorded = await manager.streams.getMessage('USER_QUARANTINE', {
        last_by_subj: 'user.quarantine',
      });
      const evidence = JSON.parse(new TextDecoder().decode(recorded.data));
      expect(evidence.subject).toBe('wallpaper.uploaded');
      expect(evidence.reason).toBe('exhausted');
      expect(JSON.parse(Buffer.from(evidence.data, 'base64').toString())).toEqual(
        wallpaperEvent('exhausted')
      );
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'recovers replica health when another replica acknowledges its failed delivery',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-replica-recovery-contract',
      retryDelayMs: 2000,
      shutdownTimeoutMs: 200,
    };
    const blockerStarted = await Effect.runPromise(Deferred.make<void>());
    const releaseBlocker = await Effect.runPromise(Deferred.make<void>());
    const unused = () => Effect.die('Unexpected maintenance task');
    const replica = (failFirst: boolean) => {
      const maintenance = Layer.effect(
        Maintenance,
        Effect.gen(function* () {
          const store = yield* MaintenanceStore;
          return Maintenance.of({
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: (ownership) =>
              failFirst && ownership.wallpaperId === 'wp_replica-retry'
                ? Effect.fail(new MaintenanceFailure({ operation: 'project', cause: 'offline' }))
                : Effect.gen(function* () {
                    if (failFirst) {
                      yield* Deferred.succeed(blockerStarted, undefined);
                      yield* Deferred.await(releaseBlocker);
                    }
                    yield* store.recordWallpaperOwnership(ownership);
                  }),
          });
        })
      ).pipe(
        Layer.provide(
          eventStoreLayer().pipe(
            Layer.provide(databaseLayer({ databaseUrl: database.getConnectionUri() }))
          )
        )
      );
      return ManagedRuntime.make(
        ownershipConsumerLayer(options).pipe(
          Layer.provide(brokerLayer(options)),
          Layer.provide(maintenance)
        )
      );
    };
    const first = replica(true);
    const second = replica(false);
    const manager = await connection.jetstreamManager();
    const healthy = (runtime: typeof first) =>
      runtime.runPromise(Effect.flatMap(ConsumerHealth, (health) => health.check()));
    try {
      await first.runPromise(ConsumerHealth);
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('replica-retry')));
      await expect.poll(() => healthy(first)).toBe(false);
      // Keep replica A occupied so replica B receives the delayed retry.
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('replica-blocker')));
      await Effect.runPromise(Deferred.await(blockerStarted));
      await second.runPromise(ConsumerHealth);
      await expect
        .poll(
          async () =>
            (await sql`select wallpaper_id from wallpaper_ownership order by wallpaper_id`).map(
              (row) => row.wallpaper_id
            ),
          { timeout: 5000 }
        )
        .toEqual(['wp_replica-retry']);
      await expect.poll(() => healthy(first)).toBe(true);
      expect(await healthy(second)).toBe(true);
    } finally {
      await Effect.runPromise(Deferred.succeed(releaseBlocker, undefined));
      await first.dispose();
      await second.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it.each([20, 200])(
  'keeps quarantine failures unacknowledged and repairs purged partial chunks before accepting responsibility (retry delay: %i ms)',
  drivingAdapterIntegrationTests,
  async (retryDelayMs) => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-quarantine-contract',
      retryDelayMs,
      shutdownTimeoutMs: 200,
    };
    const unused = () => Effect.die('Invalid input must not enter the capability');
    const startConsumer = () =>
      ManagedRuntime.make(
        ownershipConsumerLayer(options).pipe(
          Layer.provide(brokerLayer(options)),
          Layer.provide(
            Layer.succeed(Maintenance, {
              publishPending: unused,
              cleanupEvents: unused,
              expireAliases: unused,
              recordWallpaperOwnership: unused,
            })
          )
        )
      );
    let runtime = startConsumer();
    const manager = await connection.jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await manager.streams.update('USER_QUARANTINE', {
        max_msgs: 1,
        max_msg_size: 1024,
        discard: DiscardPolicy.New,
      });
      const original = 'invalid'.repeat(500);
      const metadata = headers();
      metadata.set('ce-id', 'original-occurrence');
      metadata.set('ce-source', 'https://original.example');
      const input = await connection
        .jetstream()
        .publish('wallpaper.uploaded', original, { headers: metadata });
      await expect
        .poll(async () => (await manager.streams.info('USER_QUARANTINE')).state.messages)
        .toBe(1);
      await expect
        .poll(() => runtime.runPromise(Effect.flatMap(ConsumerHealth, (health) => health.check())))
        .toBe(false);
      expect(
        (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).num_ack_pending
      ).toBe(1);
      // Stop in-flight retries before purging, or a retry can verify a chunk that the purge then deletes.
      await runtime.dispose();
      const stopped = await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership');
      expect(stopped.ack_floor.stream_seq).toBeLessThan(input.seq);
      // Force a fetched, unacknowledged delivery independently of the old worker's shutdown timing.
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.consumers.add('WALLPAPER', stopped.config);
      const stoppedConsumer = await connection
        .jetstream()
        .consumers.get('WALLPAPER', 'user-wallpaper-ownership');
      const strandedRetry = await stoppedConsumer.next({ expires: 5000 });
      expect(strandedRetry?.info.streamSequence).toBe(input.seq);
      // Recreate the stopped durable so a fetched retry cannot hold recovery until its ACK deadline.
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      // Purge leaves deduplication IDs alive. A repeated PubAck must be verified against actual evidence.
      await manager.streams.purge('USER_QUARANTINE');
      await manager.streams.update('USER_QUARANTINE', { max_msgs: -1 });
      runtime = startConsumer();
      await runtime.runPromise(ConsumerHealth);
      await expect
        .poll(
          async () =>
            (
              await manager.streams.getMessage('USER_QUARANTINE', {
                last_by_subj: 'user.quarantine',
              })
            ).header.get('ce-type'),
          { timeout: 5000, message: 'Waiting for the repaired User quarantine manifest' }
        )
        .toBe('user.ownership.quarantine-manifest');
      const manifest = JSON.parse(
        new TextDecoder().decode(
          (await manager.streams.getMessage('USER_QUARANTINE', { last_by_subj: 'user.quarantine' }))
            .data
        )
      );
      expect(manifest.encoding).toBe('json-base64');
      const chunks: Uint8Array[] = [];
      for (const sequence of manifest.sequences) {
        const chunk = await manager.streams
          .getMessage('USER_QUARANTINE', { seq: sequence })
          .catch((cause) => {
            throw new Error(`Missing repaired User quarantine chunk ${sequence}`, { cause });
          });
        chunks.push(chunk.data);
      }
      const evidence = JSON.parse(Buffer.concat(chunks).toString());
      expect(Buffer.from(evidence.data, 'base64').toString()).toBe(original);
      expect(evidence.headers['ce-id']).toEqual(['original-occurrence']);
      expect(evidence.headers['ce-source']).toEqual(['https://original.example']);
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).ack_floor
              .stream_seq,
          { timeout: 5000 }
        )
        .toBe(input.seq);
      expect(
        await runtime.runPromise(Effect.flatMap(ConsumerHealth, (health) => health.check()))
      ).toBe(true);
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
      await manager.streams.update('USER_QUARANTINE', { max_msgs: -1, max_msg_size: -1 });
    }
  }
);

it(
  'drains an accepted ownership update and acknowledges it before closing the broker',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-drain-contract',
      shutdownTimeoutMs: 1000,
    };
    const started = Effect.runSync(Deferred.make<void>());
    const finish = Effect.runSync(Deferred.make<void>());
    const unused = () => Effect.die('Unexpected maintenance task');
    let completed = 0;
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(finish)),
                Effect.andThen(
                  Effect.sync(() => {
                    completed++;
                  })
                )
              ),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('drain')));
      await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout(2000)));
      const closing = runtime.dispose();
      await Effect.runPromise(Deferred.succeed(finish, undefined));
      await closing;
      expect(completed).toBe(1);
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).num_ack_pending
        )
        .toBe(0);
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'interrupts stalled ownership work at the drain deadline and leaves the event redeliverable',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-interrupt-contract',
      shutdownTimeoutMs: 50,
      retryDelayMs: 10,
    };
    const started = Effect.runSync(Deferred.make<void>());
    let interrupted = false;
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  })
                )
              ),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    try {
      await runtime.runPromise(ConsumerHealth);
      await connection
        .jetstream()
        .publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('interrupted')));
      await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout(2000)));
      await runtime.dispose();
      expect(interrupted).toBe(true);
      const consumer = await connection
        .jetstream()
        .consumers.get('WALLPAPER', 'user-wallpaper-ownership');
      const replay = await consumer.next({ expires: 1000 });
      expect(replay?.json()).toEqual(wallpaperEvent('interrupted'));
      replay?.ack();
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'accepts structured and binary CloudEvents while quarantining contradictory or malformed envelopes',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-envelope-contract',
      retryDelayMs: 10,
      shutdownTimeoutMs: 200,
    };
    const accepted: string[] = [];
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: (ownership) =>
              Effect.sync(() => {
                accepted.push(ownership.wallpaperId);
              }),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    const metadata = headers();
    for (const [key, value] of Object.entries({
      specversion: '1.0',
      source: 'https://wallpaperdb/ingestor',
      id: 'binary',
      type: 'wallpaper.uploaded',
      time: occurred,
    }))
      metadata.set(`ce-${key}`, value);
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = connection.jetstream();
      await js.publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('binary')), {
        headers: metadata,
      });
      await js.publish(
        'wallpaper.uploaded',
        JSON.stringify({
          specversion: '1.0',
          source: 'https://wallpaperdb/ingestor',
          id: 'structured',
          type: 'wallpaper.uploaded',
          time: occurred,
          datacontenttype: 'application/json',
          data: { wallpaper: wallpaperEvent('structured').wallpaper },
        })
      );
      await js.publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('contradiction')), {
        headers: metadata,
      });
      await js.publish(
        'wallpaper.uploaded',
        JSON.stringify({
          ...wallpaperEvent('malformed-structured'),
          specversion: '1.0',
          source: 'https://wallpaperdb/ingestor',
          id: 'malformed-structured',
          type: 'wallpaper.uploaded',
          time: occurred,
          datacontenttype: 'text/html',
        })
      );
      await expect.poll(() => accepted).toEqual(['wp_binary', 'wp_structured']);
      await expect
        .poll(async () => (await manager.streams.info('USER_QUARANTINE')).state.messages)
        .toBe(2);
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'requires envelope agreement on identity and extensions before ownership projection',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-envelope-agreement',
      retryDelayMs: 10,
      shutdownTimeoutMs: 200,
    };
    const accepted: Array<{ wallpaperId: string; profileId: string }> = [];
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: (ownership) =>
              Effect.sync(() => {
                accepted.push(ownership);
              }),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    const structured = {
      specversion: '1.0',
      source: 'https://wallpaperdb/ingestor',
      id: 'agreed',
      type: 'wallpaper.uploaded',
      time: occurred,
      datacontenttype: 'application/json',
      correlationid: 'upload-command',
      causationid: 'upload-accepted',
      causationsource: 'https://wallpaperdb/uploader',
      data: { wallpaper: wallpaperEvent('agreed').wallpaper },
    };
    const metadata = headers();
    for (const [key, value] of Object.entries({
      specversion: '1.0',
      source: structured.source,
      id: 'agreed',
      type: 'wallpaper.uploaded',
      time: occurred,
      correlationid: 'upload-command',
      causationid: 'upload-accepted',
      causationsource: 'https://wallpaperdb/uploader',
    }))
      metadata.set(`ce-${key}`, value);
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = connection.jetstream();
      await js.publish('wallpaper.uploaded', JSON.stringify(structured), { headers: metadata });
      metadata.set('ce-source', 'https://another-producer.example');
      await js.publish('wallpaper.uploaded', JSON.stringify(structured), { headers: metadata });
      metadata.set('ce-source', structured.source);
      metadata.set('ce-time', '2030-01-01T00:00:01.000Z');
      await js.publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('agreed')), {
        headers: metadata,
      });
      metadata.set('ce-time', occurred);
      metadata.set('ce-source', 'not-a-uri');
      await js.publish('wallpaper.uploaded', JSON.stringify(wallpaperEvent('agreed')), {
        headers: metadata,
      });
      const invalidOwner = {
        ...wallpaperEvent('missing-owner'),
        wallpaper: { ...wallpaperEvent('missing-owner').wallpaper, userId: null },
      };
      await js.publish('wallpaper.uploaded', JSON.stringify(invalidOwner));
      metadata.set('ce-source', structured.source);
      for (const extension of ['correlationid', 'causationid', 'causationsource'] as const) {
        metadata.set(`ce-${extension}`, 'contradiction');
        await js.publish('wallpaper.uploaded', JSON.stringify(structured), { headers: metadata });
        metadata.delete(`ce-${extension}`);
        await js.publish('wallpaper.uploaded', JSON.stringify(structured), { headers: metadata });
        metadata.set(`ce-${extension}`, structured[extension]);
        await js.publish(
          'wallpaper.uploaded',
          JSON.stringify({ ...structured, [extension]: undefined }),
          { headers: metadata }
        );
      }
      await expect
        .poll(async () => (await manager.streams.info('USER_QUARANTINE')).state.messages)
        .toBe(13);
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).num_ack_pending
        )
        .toBe(0);
      expect(accepted).toEqual([{ wallpaperId: 'wp_agreed', profileId: 'owner-before-profile' }]);
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);

it(
  'validates the published contract and envelope agreement, and subscribes only to supported ownership facts',
  drivingAdapterIntegrationTests,
  async () => {
    const options = {
      url: nats.getConnectionUrl(),
      stream: 'WALLPAPER',
      serviceName: 'user-publication-envelope',
      shutdownTimeoutMs: 200,
    };
    const accepted: Array<{ wallpaperId: string; profileId: string }> = [];
    const unused = () => Effect.die('Unexpected maintenance task');
    const runtime = ManagedRuntime.make(
      ownershipConsumerLayer(options).pipe(
        Layer.provide(brokerLayer(options)),
        Layer.provide(
          Layer.succeed(Maintenance, {
            publishPending: unused,
            cleanupEvents: unused,
            expireAliases: unused,
            recordWallpaperOwnership: (ownership) =>
              Effect.sync(() => {
                accepted.push(ownership);
              }),
          })
        )
      )
    );
    const manager = await connection.jetstreamManager();
    const event = {
      specversion: '1.0',
      source: 'https://wallpaperdb/wallpaper',
      id: 'published-occurrence',
      type: 'wallpaper.published',
      time: occurred,
      datacontenttype: 'application/json',
      correlationid: 'wallpaper',
      causationid: 'source-accepted',
      causationsource: 'https://wallpaperdb/asset',
      data: {
        wallpaperId: 'wallpaper',
        contributorId: 'contributor',
        assetId: 'asset',
        firstSourceId: 'source',
        initialAnalysisSourceId: 'source',
      },
    };
    const metadata = () => {
      const carrier = headers();
      for (const key of [
        'specversion',
        'source',
        'id',
        'type',
        'time',
        'correlationid',
        'causationid',
        'causationsource',
      ] as const)
        carrier.set(`ce-${key}`, event[key]);
      return carrier;
    };
    try {
      await runtime.runPromise(ConsumerHealth);
      const js = connection.jetstream();
      await js.publish('wallpaper.published', JSON.stringify(event), { headers: metadata() });
      const invalid: Array<{
        payload: string | Uint8Array;
        metadata?: ReturnType<typeof headers>;
      }> = [
        { payload: '{' },
        { payload: new Uint8Array([0xff]) },
        { payload: JSON.stringify({ ...event, data: { ...event.data, contributorId: '' } }) },
        {
          payload: JSON.stringify({ ...event, data: { ...event.data, storageKey: 'not-public' } }),
        },
        { payload: JSON.stringify({ ...event, data: { ...event.data, assetId: undefined } }) },
        { payload: JSON.stringify({ ...event, specversion: undefined }) },
        { payload: JSON.stringify({ ...event, source: 'invalid-uri' }) },
        { payload: JSON.stringify({ ...event, time: 'invalid-time' }) },
        { payload: JSON.stringify({ ...event, type: 'wallpaper.uploaded' }) },
        { payload: JSON.stringify({ ...event, datacontenttype: 'text/plain' }) },
        { payload: JSON.stringify(event.data) },
      ];
      for (const key of [
        'id',
        'source',
        'time',
        'type',
        'correlationid',
        'causationid',
        'causationsource',
      ] as const) {
        const carrier = metadata();
        carrier.set(
          `ce-${key}`,
          key === 'source'
            ? 'https://another.example'
            : key === 'time'
              ? '2030-01-01T00:00:01.000Z'
              : 'contradiction'
        );
        invalid.push({ payload: JSON.stringify(event), metadata: carrier });
      }
      const duplicate = metadata();
      duplicate.append('ce-id', event.id);
      invalid.push({ payload: JSON.stringify(event), metadata: duplicate });
      let lastSequence = 0;
      for (const input of invalid)
        lastSequence = (
          await js.publish('wallpaper.published', input.payload, { headers: input.metadata })
        ).seq;
      await js.publish('wallpaper.future', JSON.stringify(event));
      await expect
        .poll(
          async () =>
            (await manager.consumers.info('WALLPAPER', 'user-wallpaper-publication-ownership'))
              .ack_floor.stream_seq
        )
        .toBe(lastSequence);
      expect(accepted).toEqual([{ wallpaperId: 'wallpaper', profileId: 'contributor' }]);
      expect((await manager.streams.info('USER_QUARANTINE')).state.messages).toBe(invalid.length);
      expect(
        (await manager.consumers.info('WALLPAPER', 'user-wallpaper-publication-ownership')).config
          .filter_subject
      ).toBe('wallpaper.published');
      expect(
        (await manager.consumers.info('WALLPAPER', 'user-wallpaper-ownership')).config
          .filter_subject
      ).toBe('wallpaper.uploaded');
    } finally {
      await runtime.dispose();
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-ownership');
      await manager.consumers.delete('WALLPAPER', 'user-wallpaper-publication-ownership');
      await manager.streams.purge('WALLPAPER');
    }
  }
);
