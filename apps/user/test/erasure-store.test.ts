import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { ErasureStore } from '../src/capabilities/erasure/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import { AttachmentDelivery } from '../src/capabilities/picture-attachments/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureStoreContract } from './contracts/erasure-store.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('PostgreSQL erasure', drivenAdapterIntegrationTests, () => {
  const { now, run, create, erase, attachments, rowsMentioning, ...database } = erasureDatabase();
  /** Stores the ledger entry that is due, so that the erasure can go on. */
  const recordEntry = () =>
    run(
      ErasureStore.use((store) =>
        store
          .claimLedgerEntry(now, now)
          .pipe(
            Effect.flatMap((due) => (due ? store.ledgerEntryStored(due, now, now) : Effect.void))
          )
      )
    );

  describe('shared ErasureStore contract', () => {
    erasureStoreContract(async () => ({
      store: await database.runtime().runPromise(ErasureStore),
      isErased: (profileId) => run(ProfileStore.use((store) => store.isErased(profileId))),
    }));
  });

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
    await create('owner', 'ada');
    await run(ErasureStore.use((store) => store.begin('owner', now, 'token-hash')));
    expect(await run(MaintenanceStore.use((store) => store.pendingEvents()))).toEqual([]);
    await recordEntry();
    const [announcement] = await run(MaintenanceStore.use((store) => store.pendingEvents()));
    expect(announcement).toBeDefined();
    const confirmDue = async () => {
      for (;;) {
        const command = await run(
          ErasureStore.use((store) => store.claimCommand(now, new Date(now.getTime() + 1)))
        );
        if (!command) return;
        const { id: commandId, target } = command;
        await run(
          ErasureStore.use((store) =>
            store.confirmCommand(
              target === 'wallpapers'
                ? { commandId, target, deletedWallpapers: 1 }
                : { commandId, target },
              now
            )
          )
        );
      }
    };
    await confirmDue();
    await run(ErasureStore.use((store) => store.confirmIdentityDeletion('owner', now, now)));
    await confirmDue();
    await recordEntry();
    // An unpublished profile.deleted announcement keeps the fence row alive so pendingEvents sees it.
    await run(ErasureStore.use((store) => store.removeExpired(now, new Date(now.getTime() - 1))));
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, outbox_events: 1 });
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1 });
    await run(ErasureStore.use((store) => store.removeExpired(now, new Date(now.getTime() - 1))));
    expect(await rowsMentioning('owner')).toEqual({});
    expect(await run(ErasureStore.use((store) => store.receipt('token-hash')))).toEqual({
      deletedWallpapers: 2,
      assetsWithdrawn: true,
      identityDeleted: true,
      completedAt: now,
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
    const expiresAt = new Date(now.getTime() + 1);
    await run(ErasureStore.use((store) => store.begin('owner', now, 'token-hash')));
    await database.sql()`update profile_erasures set expires_at = ${expiresAt.toISOString()}`;
    const confirmDue = async () => {
      for (;;) {
        const command = await run(ErasureStore.use((store) => store.claimCommand(now, expiresAt)));
        if (!command) return;
        await run(
          ErasureStore.use((store) =>
            store.confirmCommand(
              { commandId: command.id, target: 'wallpapers', deletedWallpapers: 0 },
              now
            )
          )
        );
        await run(
          ErasureStore.use((store) =>
            store.confirmCommand({ commandId: command.id, target: 'assets' }, now)
          )
        );
      }
    };
    const completedAt = async () =>
      (await run(ErasureStore.use((store) => store.receipt('token-hash'))))?.completedAt;
    await recordEntry();
    await confirmDue();
    expect(await completedAt()).toBeNull();
    await run(ErasureStore.use((store) => store.removeExpired(expiresAt, now)));
    expect(
      await run(ErasureStore.use((store) => store.claimIdentityDeletion(now, expiresAt)))
    ).toMatchObject({ profileId: 'owner' });
    await run(ErasureStore.use((store) => store.confirmIdentityDeletion('owner', now, expiresAt)));
    await confirmDue();
    await recordEntry();
    expect(await completedAt()).toEqual(now);
  });

  it('announces a repeated erasure once and forgets the announcement after publication', async () => {
    await create('owner', 'ada');
    await erase();
    await recordEntry();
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
    const entry = { profileId: 'owner', startedAt: now };
    for (const _ of [1, 2]) {
      await run(ErasureStore.use((store) => store.replay(entry, now, now)));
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
