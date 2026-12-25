import { describe, expect, it } from 'vitest';
import { ErasureStore } from '../src/capabilities/erasure/index.js';
import { MaintenanceStore } from '../src/capabilities/maintenance/index.js';
import { ProfileStore } from '../src/capabilities/profile/index.js';
import { erasureStoreContract } from './contracts/erasure-store.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

describe('PostgreSQL erasure', drivenAdapterIntegrationTests, () => {
  const { now, run, create, erase, attachments, rowsMentioning, ...database } = erasureDatabase();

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
    const [announcement] = await run(MaintenanceStore.use((store) => store.pendingEvents()));
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    const confirmDue = async () => {
      for (;;) {
        const command = await run(
          ErasureStore.use((store) => store.claimCommand(now, new Date(now.getTime() + 1)))
        );
        if (!command) return;
        const { id: commandId, target } = command;
        await run(
          ErasureStore.use((store) => store.confirmCommand({ commandId, target, count: 1 }, now))
        );
      }
    };
    await confirmDue();
    await run(ErasureStore.use((store) => store.confirmIdentityDeletion('owner', now, now)));
    await confirmDue();
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1 });
    await run(ErasureStore.use((store) => store.removeExpired(now, new Date(now.getTime() - 1))));
    expect(await rowsMentioning('owner')).toEqual({});
    expect(await run(ErasureStore.use((store) => store.receipt('token-hash')))).toEqual({
      deletedWallpapers: 2,
      withdrawnAssets: 2,
      identityDeleted: true,
      completedAt: now,
    });
  });

  it('announces a repeated erasure once and forgets the announcement after publication', async () => {
    await create('owner', 'ada');
    await erase();
    const pending = () => run(MaintenanceStore.use((store) => store.pendingEvents()));
    const [announcement] = await pending();
    await erase();
    expect(await pending()).toEqual([announcement]);
    await run(
      MaintenanceStore.use((store) => store.markPublished(announcement?.id ?? '', new Date()))
    );
    expect(await rowsMentioning('owner')).toEqual({ profile_erasures: 1, erasure_commands: 2 });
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

  describe('deleted Wallpapers', () => {
    const own = (wallpaperId: string, profileId = 'owner') =>
      run(
        MaintenanceStore.use((store) => store.recordWallpaperOwnership({ wallpaperId, profileId }))
      );
    const remove = (wallpaperId: string, at = now) =>
      run(MaintenanceStore.use((store) => store.removeWallpaperOwnership(wallpaperId, at)));
    const forget = (cutoff: Date) =>
      run(MaintenanceStore.use((store) => store.forgetDeletedWallpapers(cutoff)));
    const owned = async () =>
      (
        await database.sql()`select wallpaper_id from wallpaper_ownership order by wallpaper_id`
      ).map((row) => row.wallpaper_id);

    it('removes the ownership for good, whichever arrives first, and keeps no contributor', async () => {
      await own('wp_kept');
      await own('wp_deleted');
      await remove('wp_deleted');
      await remove('wp_early');
      for (const wallpaperId of ['wp_deleted', 'wp_early']) await own(wallpaperId);
      expect(await owned()).toEqual(['wp_kept']);
      expect(await rowsMentioning('wp_deleted')).toEqual({ deleted_wallpapers: 1 });
      expect(await rowsMentioning('owner')).toEqual({ wallpaper_ownership: 1 });
    });

    it('never restores the ownership when publication and deletion compete', async () => {
      for (let round = 0; round < 20; round++)
        await Promise.all([own(`wp_${round}`), remove(`wp_${round}`)]);
      expect(await owned()).toEqual([]);
    });

    it('forgets a deletion only after its latest notice expired', async () => {
      const later = new Date(now.getTime() + 1);
      await remove('wp_deleted');
      await remove('wp_deleted', later);
      await forget(now);
      await own('wp_deleted');
      expect(await owned()).toEqual([]);
      await forget(later);
      expect(await rowsMentioning('wp_deleted')).toEqual({});
    });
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
