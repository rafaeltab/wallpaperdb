import { Effect, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../src/capabilities/projection/index.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterIntegrationTests } from './tags.js';

const { applied, unavailable } = gatewayDsl.openSearch.outcomes;
const unchanged = { _tag: 'Success', success: { _tag: 'Unchanged' } };
/** Joins a published Wallpaper with its colors, which writes its color bank. */
const colors = (id: string): ProjectionChange =>
  buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);

describe('Concurrent wallpaper writes', drivenAdapterIntegrationTests, () => {
  it('shares refreshes between the wallpapers of a burst', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      const ids = Array.from({ length: 16 }, (_, index) => `burst-${index}`);
      const release = server.hold('refresh');
      const writes = ids.map((id) =>
        gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished(id))
      );
      const written = () =>
        server.count('write wallpapers') + server.count('write-refresh wallpapers');
      await expect.poll(written).toBe(16);
      release();
      expect(await Promise.all(writes)).toEqual(ids.map(() => expect.objectContaining(applied)));
      expect(server.count('refresh') + server.count('write-refresh')).toBeLessThanOrEqual(4);
    });
  });

  it('refreshes an idle publication in the same request as its write', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      expect(
        await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('idle'))
      ).toMatchObject(applied);
      expect(server.events.filter((event) => event.endsWith(' wallpapers/idle'))).toEqual([
        'read wallpapers/idle',
        'write-refresh wallpapers/idle',
      ]);
      expect(server.count('refresh') + server.count('write-refresh')).toBe(1);
    });
  });

  it('reports a write only after a refresh that started later', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      const releaseFirst = server.hold('write-refresh wallpapers/first');
      const first = gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('first'));
      await expect.poll(() => server.count('write-refresh')).toBe(1);
      const release = server.hold('refresh');
      const second = gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('second'));
      await expect.poll(() => server.count('refresh')).toBe(1);
      let reported = false;
      const third = gatewayDsl.openSearch
        .apply(gateway, buildWallpaperPublished('third'))
        .finally(() => {
          reported = true;
        });
      await expect.poll(() => server.count('write wallpapers/third')).toBe(1);
      const releaseLater = server.hold('refresh');
      release();
      expect(await second).toMatchObject(applied);
      await expect.poll(() => server.count('refresh')).toBe(2);
      expect(reported).toBe(false);
      releaseLater();
      expect(await third).toMatchObject(applied);
      releaseFirst();
      expect(await first).toMatchObject(applied);
    });
  });

  it.each([
    ['publication', 'replayed', (id: string) => buildWallpaperPublished(id)],
    ['deletion', 'removed', (id: string) => buildWallpaperDeleted(id)],
  ])(
    'makes a stored %s searchable when its replay follows a failed refresh',
    async (_, id, change) => {
      await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
        const release = server.hold('write-refresh wallpapers/other');
        const other = gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('other'));
        await expect.poll(() => server.count('write-refresh')).toBe(1);
        server.failedShards = 1;
        expect(await gatewayDsl.openSearch.apply(gateway, change(id))).toMatchObject(unavailable);
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        server.failedShards = 0;
        const refreshes = server.count('refresh wallpapers');
        expect(await gatewayDsl.openSearch.apply(gateway, change(id))).toMatchObject({
          _tag: 'Success',
        });
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        expect(server.count('refresh wallpapers')).toBe(refreshes + 1);
        release();
        expect(await other).toMatchObject(applied);
      });
    }
  );

  it('completes a deletion only after a refresh that started once its tombstone was stored', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      const id = 'republished';
      expect(await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished(id))).toMatchObject(
        applied
      );
      const releaseOther = server.hold('write-refresh wallpapers/other');
      const other = gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('other'));
      await expect.poll(() => server.count('write-refresh wallpapers/other')).toBe(1);
      const release = server.hold('refresh wallpapers');
      const publication = gatewayDsl.openSearch.apply(
        gateway,
        buildWallpaperPublished(id, { version: 2 })
      );
      await expect.poll(() => server.count('refresh wallpapers')).toBe(1);
      let reported = false;
      const deletion = gatewayDsl.openSearch
        .apply(gateway, buildWallpaperDeleted(id))
        .finally(() => {
          reported = true;
        });
      await expect.poll(() => server.count(`write wallpapers/${id}`)).toBe(2);
      const releaseLater = server.hold('refresh wallpapers');
      release();
      expect(await publication).toMatchObject(applied);
      await expect.poll(() => server.count('refresh wallpapers')).toBe(2);
      expect(reported).toBe(false);
      expect(server.count('write asset-capabilities/asset-republished')).toBe(1);
      releaseLater();
      expect(await deletion).toMatchObject(applied);
      releaseOther();
      expect(await other).toMatchObject(applied);
      expect(await Effect.runPromise(gateway.read.wallpaper(id))).toBeNull();
    });
  });

  it('makes the color records of an Asset searchable before a deletion looks for them', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      await gatewayDsl.openSearch.apply(gateway, colors('colored'));
      expect(server.count('write-refresh asset-colors')).toBe(0);
      expect(
        await gatewayDsl.openSearch.apply(gateway, buildWallpaperDeleted('colored'))
      ).toMatchObject(applied);
      expect(server.events.filter((event) => event.endsWith(' asset-colors'))).toEqual([
        'refresh asset-colors',
        'remove asset-colors',
      ]);
    });
  });

  it('writes one color bank at a time while publications continue', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      const ids = ['colored-1', 'colored-2'];
      for (const id of ids) await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished(id));
      const banks = server.count('write-refresh wallpapers/colored');
      const reads = server.count('read wallpapers/colored');
      const release = server.hold('write-refresh wallpapers/colored');
      const writes = ids.map((id) => gatewayDsl.openSearch.apply(gateway, colors(id)));
      await expect.poll(() => server.count('read wallpapers/colored')).toBe(reads + 2);
      await expect.poll(() => server.count('write-refresh wallpapers/colored')).toBe(banks + 1);
      expect(
        await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('plain'))
      ).toMatchObject(applied);
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 1);
      release();
      expect(await Promise.all(writes)).toEqual(ids.map(() => expect.objectContaining(applied)));
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 2);
    });
  });

  it('never sends a color bank whose delivery is interrupted while it waits', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      for (const id of ['active', 'waiting', 'later']) {
        await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished(id));
      }
      const writes = server.count('write-refresh');
      const reads = server.count('read wallpapers/waiting');
      const release = server.hold('write-refresh wallpapers/active');
      const active = gatewayDsl.openSearch.apply(gateway, colors('active'));
      await expect.poll(() => server.count('write-refresh')).toBe(writes + 1);
      const waiting = Effect.runFork(gateway.projectionStore.apply(colors('waiting')));
      await expect.poll(() => server.count('read wallpapers/waiting')).toBe(reads + 1);
      await Effect.runPromise(Fiber.interrupt(waiting));
      release();
      expect(await active).toMatchObject(applied);
      expect(await gatewayDsl.openSearch.apply(gateway, colors('later'))).toMatchObject(applied);
      expect(server.count('write-refresh wallpapers/waiting')).toBe(1);
    });
  });

  it('keeps every change to one wallpaper that arrives at the same time', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (_server, gateway) => {
      const outcomes = await Promise.all([
        gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('joined')),
        gatewayDsl.openSearch.apply(gateway, buildAssetCapabilitiesAnnounced('asset-joined', '1')),
        gatewayDsl.openSearch.apply(gateway, colors('joined')),
      ]);
      expect(outcomes.every(({ _tag }) => _tag === 'Success')).toBe(true);
      expect(await Effect.runPromise(gateway.read.wallpaper('joined'))).toMatchObject({
        profileId: 'owner-joined',
        asset: { id: 'asset-joined' },
      });
      expect(await gatewayDsl.openSearch.apply(gateway, colors('joined'))).toMatchObject(unchanged);
    });
  });

  it('holds later changes back until failing storage answers again', async () => {
    await gatewayDsl.openSearch.withSearchServer(async (server, gateway) => {
      server.failing.add('read').add('write');
      expect(
        await gatewayDsl.openSearch.apply(gateway, buildWallpaperPublished('failed'))
      ).toMatchObject(unavailable);
      const held = [buildWallpaperPublished('failed'), buildWallpaperPublished('held')].map(
        (change) => gatewayDsl.openSearch.apply(gateway, change)
      );
      await expect
        .poll(() => server.count('read wallpapers/availability'), { timeout: 5000 })
        .toBe(2);
      expect(server.count('read asset-capabilities/asset-held')).toBe(0);
      server.failing.clear();
      expect(await Promise.all(held)).toEqual(held.map(() => expect.objectContaining(applied)));
    });
  });
});
