import { Effect, Fiber, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Database } from '../src/adapters/database/index.js';
import {
  erasureResultsLayer,
  erasuresLayer,
  replayErasures,
} from '../src/adapters/erasure/index.js';
import {
  type ErasureCommand,
  ErasureCommands,
  ErasureLedger,
  ErasureLedgerHistory,
  ErasureResults,
  Erasures,
  IdentityDeletion,
} from '../src/capabilities/erasure/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import { AttachmentDelivery } from '../src/capabilities/picture-attachments/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const DAY = 86_400_000;
const start = new Date('2040-01-01T00:00:00.000Z');

describe('PostgreSQL erasure', drivenAdapterIntegrationTests, () => {
  const { now, run, create, erase, attachments, rowsMentioning, ...database } = erasureDatabase();
  const runtimes: Array<ManagedRuntime.ManagedRuntime<Erasures | ErasureResults, unknown>> = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (runtimes.length) await runtimes.pop()?.dispose();
  });

  async function wiredErasures(
    entries: ReadonlyArray<{ profileId: string; startedAt: Date }> = []
  ) {
    const db = await database.runtime().runPromise(Database);
    const sent: ErasureCommand[] = [];
    const deps = Layer.mergeAll(
      Layer.succeed(Database, db),
      Layer.succeed(IdentityDeletion, { delete: () => Effect.void }),
      Layer.succeed(ErasureLedger, { record: () => Effect.void }),
      Layer.succeed(ErasureCommands, {
        send: (command) =>
          Effect.sync(() => {
            sent.push(command);
          }),
      }),
      Layer.succeed(ErasureLedgerHistory, {
        read: () => Effect.succeed({ createdAt: new Date(0), entries }),
      })
    );
    const layer = Layer.merge(erasuresLayer, erasureResultsLayer).pipe(Layer.provideMerge(deps));
    const runtime = ManagedRuntime.make(layer);
    runtimes.push(runtime);
    const exec = <A, E>(use: (e: Erasures) => Effect.Effect<A, E>) =>
      runtime.runPromise(Erasures.use(use));
    const confirmDue = async (deletedWallpapers = 1) => {
      await exec((e) => e.sendDue());
      for (const { id: commandId, target } of sent.splice(0))
        await runtime.runPromise(
          ErasureResults.use((r) =>
            r.confirmed(
              target === 'wallpapers'
                ? { commandId, target, deletedWallpapers }
                : { commandId, target }
            )
          )
        );
    };
    return { exec, confirmDue, layer, sent };
  }

  it('leaves the Profile ID only in the fence and the deletion announcement', async () => {
    await create('owner', 'lina', 'https://img.clerk.com/private');
    await create('other', 'grace');
    for (const handle of ['lina-two', 'lina-three'])
      await run(
        ProfileStore.use((store) =>
          store.transact({ profileId: 'owner', now, handle }, () => ({
            _tag: 'Change',
            mutation: { type: 'handle', handle, scheduledAliases: [] },
          }))
        )
      );
    for (const [wallpaperId, profileId] of [
      ['wp_owner', 'owner'],
      ['wp_other', 'other'],
    ] as const)
      await run(
        MaintenanceStore.use((store) => store.recordWallpaperOwnership({ wallpaperId, profileId }))
      );
    await attachments((service) => service.begin({ profileId: 'owner' }, 'first', 3));

    await erase();

    expect(await rowsMentioning('owner')).toEqual({
      profile_erasures: 1,
      erasure_commands: 2,
      outbox_events: 1,
    });
    expect(await rowsMentioning('lina')).toEqual({});
    expect(await rowsMentioning('img.clerk.com')).toEqual({});
    expect(
      await database.sql()`select subject, published_at, payload->'profile' as profile from outbox_events where aggregate_id = 'owner'`
    ).toEqual([
      { subject: 'profile.deleted', published_at: null, profile: { id: 'owner', version: 4 } },
    ]);
    expect(await run(ProfileStore.use((store) => store.read('other', now)))).toMatchObject({
      handle: 'grace',
      version: 1,
    });
    expect(await database.sql()`select wallpaper_id from wallpaper_ownership`).toEqual([
      { wallpaper_id: 'wp_other' },
    ]);
  });

  it('forgets the Profile ID once the erasure is confirmed and its fence has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    await create('owner', 'ada');
    const wired = await wiredErasures();
    const outcome = await wired.exec((e) => e.request({ profileId: 'owner' }));
    if (outcome._tag !== 'Accepted') throw new Error(outcome.reason);
    expect(await run(MaintenanceStore.use((store) => store.pendingEvents()))).toEqual([]);
    await wired.exec((e) => e.recordDue());
    const [announcement] = await run(MaintenanceStore.use((store) => store.pendingEvents()));
    expect(announcement).toBeDefined();

    await wired.confirmDue(1);
    await wired.exec((e) => e.deleteIdentities());
    await wired.confirmDue(1);
    // Completing 1ms after identity deletion means the 14d receipt outlives the 14d fence by 1ms.
    const completedAt = new Date(start.getTime() + 1);
    vi.setSystemTime(completedAt);
    await wired.exec((e) => e.recordDue());
    // Removing the expired fence must not strand an unpublished profile.deleted announcement.
    vi.setSystemTime(start.getTime() + 14 * DAY);
    await wired.exec((e) => e.removeExpired());
    expect(await rowsMentioning('owner')).toEqual({ outbox_events: 1 });
    expect(await run(MaintenanceStore.use((store) => store.pendingEvents()))).toEqual([
      announcement,
    ]);
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    expect(await rowsMentioning('owner')).toEqual({});
    expect(await wired.exec((e) => e.receipt(outcome.receiptToken))).toEqual({
      deletedWallpapers: 2,
      assetsWithdrawn: true,
      identityDeleted: true,
      completedAt,
    });
  });

  it('fences picture_asset_capabilities even when capabilities arrive only after erasure', async () => {
    await create('owner', 'ada');
    await database.sql()`update profiles set picture_asset_id = 'asset_late_hdr' where id = 'owner'`;
    await erase();
    await run(
      MaintenanceStore.use((store) =>
        store.recordAssetCapabilities({
          assetId: 'asset_late_hdr',
          revision: 3n,
          terminal: false,
          hdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
        })
      )
    );
    expect(
      await database.sql()`select terminal, hdr_format, hdr_motion, hdr_gamut from picture_asset_capabilities where asset_id = 'asset_late_hdr'`
    ).toEqual([{ terminal: true, hdr_format: null, hdr_motion: null, hdr_gamut: null }]);
  });

  it('goes on with the saga after a replica from before it confirmed the identity deletion', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    const wired = await wiredErasures();
    const outcome = await wired.exec((e) => e.request({ profileId: 'owner' }));
    if (outcome._tag !== 'Accepted') throw new Error(outcome.reason);
    const expiresAt = new Date(start.getTime() - 1);
    await database.sql()`update profile_erasures set expires_at = ${expiresAt.toISOString()}`;
    const completedAt = async () =>
      (await wired.exec((e) => e.receipt(outcome.receiptToken)))?.completedAt;
    await wired.exec((e) => e.recordDue());
    await wired.confirmDue(0);
    expect(await completedAt()).toBeNull();
    await wired.exec((e) => e.removeExpired());
    expect(await wired.exec((e) => e.deleteIdentities())).toEqual({ completed: 1, failed: 0 });
    await wired.confirmDue(0);
    await wired.exec((e) => e.recordDue());
    expect(await completedAt()).toEqual(start);
  });

  it('announces a repeated erasure once and forgets the announcement after publication', async () => {
    await create('owner', 'ada');
    const wired = await wiredErasures();
    await erase();
    await wired.exec((e) => e.recordDue());
    const pending = () => run(MaintenanceStore.use((store) => store.pendingEvents()));
    const [announcement] = await pending();
    expect(announcement).toBeDefined();
    await erase();
    expect(await pending()).toEqual([announcement]);
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, erasure_commands: 2 });
  });

  it('announces a replayed deletion with a version that nothing restored can beat', async () => {
    await create('owner', 'ada');
    const wired = await wiredErasures([{ profileId: 'owner', startedAt: now }]);
    for (const _ of [1, 2]) {
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(now.getTime() + DAY);
          const erasures = yield* Erasures;
          const results = yield* ErasureResults;
          let done = false;
          const running = yield* Effect.forkChild(
            replayErasures(now).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  done = true;
                })
              )
            )
          );
          while (!done) {
            yield* erasures.sendDue();
            for (const { id: commandId, target } of wired.sent.splice(0))
              yield* results.confirmed(
                target === 'wallpapers'
                  ? { commandId, target, deletedWallpapers: 0 }
                  : { commandId, target }
              );
            yield* TestClock.adjust(1_000);
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
          }
          return yield* Fiber.join(running);
        }).pipe(Effect.provide(Layer.merge(wired.layer, TestClock.layer())))
      );
      expect(
        await database.sql()`select payload->'profile'->'version' as version from outbox_events`
      ).toEqual([{ version: 2 ** 31 - 1 }]);
    }
  });

  it('fences a User without a Profile and announces nothing', async () => {
    await erase();
    expect(await create('owner', 'ada')).toBeNull();
    expect(await run(MaintenanceStore.use((store) => store.pendingEvents()))).toEqual([]);
  });

  it('drops late facts about an erased User', async () => {
    await create('owner', 'ada');
    await erase();
    await run(
      MaintenanceStore.use((store) =>
        store.recordWallpaperOwnership({ wallpaperId: 'wp_late', profileId: 'owner' })
      )
    );
    expect(await database.sql()`select wallpaper_id from wallpaper_ownership`).toEqual([]);
  });

  it('alerts about an unreadable erasure result apart from picture confirmations', async () => {
    await run(
      AttachmentDelivery.use((delivery) => delivery.quarantine('result', '{}', 'invalid-erasure'))
    );
    expect(await run(AttachmentDelivery.use((delivery) => delivery.alerts()))).toMatchObject([
      { scope: 'erasure', reason: 'invalid' },
    ]);
  });

  it('never leaves a Profile behind when creation and erasure compete', async () => {
    for (let round = 0; round < 10; round++) {
      const profileId = `racer_${round}`;
      await Promise.all([create(profileId, `racer-${round}`), erase(profileId)]);
      expect(await run(ProfileStore.use((store) => store.read(profileId, now)))).toBeNull();
      expect(await create(profileId, `late-${round}`)).toBeNull();
    }
  });
});
