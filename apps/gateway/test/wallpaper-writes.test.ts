import { Effect, Fiber } from 'effect';
import { describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../src/capabilities/projection/index.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './dsl/domain/events.js';
import { openSearchDsl } from './dsl/opensearch.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const { applied, unavailable } = openSearchDsl.outcomes;
const unchanged = { _tag: 'Success', success: { _tag: 'Unchanged' } };
/** Joins a published Wallpaper with its colors, which writes its color bank. */
const colors = (id: string): ProjectionChange =>
  buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);

describe('Concurrent wallpaper writes', drivenAdapterIntegrationTests, () => {
  it('shares refreshes between the wallpapers of a burst', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      const ids = Array.from({ length: 16 }, (_, index) => `burst-${index}`);
      const release = server.hold('refresh');
      const writes = ids.map((id) => openSearchDsl.apply(gateway, buildWallpaperPublished(id)));
      const written = () =>
        server.count('write wallpapers') + server.count('write-refresh wallpapers');
      await expect.poll(written).toBe(16);
      release();
      expect(await Promise.all(writes)).toEqual(ids.map(() => expect.objectContaining(applied)));
      expect(server.count('refresh') + server.count('write-refresh')).toBeLessThanOrEqual(4);
    });
  });

  it('refreshes an idle publication in the same request as its write', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      expect(await openSearchDsl.apply(gateway, buildWallpaperPublished('idle'))).toMatchObject(
        applied
      );
      expect(server.events.filter((event) => event.endsWith(' wallpapers/idle'))).toEqual([
        'read wallpapers/idle',
        'write-refresh wallpapers/idle',
      ]);
      expect(server.count('refresh') + server.count('write-refresh')).toBe(1);
    });
  });

  it('reports a write only after a refresh that started later', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      const releaseFirst = server.hold('write-refresh wallpapers/first');
      const first = openSearchDsl.apply(gateway, buildWallpaperPublished('first'));
      await expect.poll(() => server.count('write-refresh')).toBe(1);
      const release = server.hold('refresh');
      const second = openSearchDsl.apply(gateway, buildWallpaperPublished('second'));
      await expect.poll(() => server.count('refresh')).toBe(1);
      let reported = false;
      const third = openSearchDsl.apply(gateway, buildWallpaperPublished('third')).finally(() => {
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
      await openSearchDsl.withSearchServer(async (server, gateway) => {
        const release = server.hold('write-refresh wallpapers/other');
        const other = openSearchDsl.apply(gateway, buildWallpaperPublished('other'));
        await expect.poll(() => server.count('write-refresh')).toBe(1);
        server.failedShards = 1;
        expect(await openSearchDsl.apply(gateway, change(id))).toMatchObject(unavailable);
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        server.failedShards = 0;
        const refreshes = server.count('refresh wallpapers');
        expect(await openSearchDsl.apply(gateway, change(id))).toMatchObject({ _tag: 'Success' });
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        expect(server.count('refresh wallpapers')).toBe(refreshes + 1);
        release();
        expect(await other).toMatchObject(applied);
      });
    }
  );

  it('completes a deletion only after a refresh that started once its tombstone was stored', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      const id = 'republished';
      expect(await openSearchDsl.apply(gateway, buildWallpaperPublished(id))).toMatchObject(
        applied
      );
      const releaseOther = server.hold('write-refresh wallpapers/other');
      const other = openSearchDsl.apply(gateway, buildWallpaperPublished('other'));
      await expect.poll(() => server.count('write-refresh wallpapers/other')).toBe(1);
      const release = server.hold('refresh wallpapers');
      const publication = openSearchDsl.apply(gateway, buildWallpaperPublished(id, { version: 2 }));
      await expect.poll(() => server.count('refresh wallpapers')).toBe(1);
      let reported = false;
      const deletion = openSearchDsl.apply(gateway, buildWallpaperDeleted(id)).finally(() => {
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
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      await openSearchDsl.apply(gateway, colors('colored'));
      expect(server.count('write-refresh asset-colors')).toBe(0);
      expect(await openSearchDsl.apply(gateway, buildWallpaperDeleted('colored'))).toMatchObject(
        applied
      );
      expect(server.events.filter((event) => event.endsWith(' asset-colors'))).toEqual([
        'refresh asset-colors',
        'remove asset-colors',
      ]);
    });
  });

  it('writes one color bank at a time while publications continue', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      const ids = ['colored-1', 'colored-2'];
      for (const id of ids) await openSearchDsl.apply(gateway, buildWallpaperPublished(id));
      const banks = server.count('write-refresh wallpapers/colored');
      const reads = server.count('read wallpapers/colored');
      const release = server.hold('write-refresh wallpapers/colored');
      const writes = ids.map((id) => openSearchDsl.apply(gateway, colors(id)));
      await expect.poll(() => server.count('read wallpapers/colored')).toBe(reads + 2);
      await expect.poll(() => server.count('write-refresh wallpapers/colored')).toBe(banks + 1);
      expect(await openSearchDsl.apply(gateway, buildWallpaperPublished('plain'))).toMatchObject(
        applied
      );
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 1);
      release();
      expect(await Promise.all(writes)).toEqual(ids.map(() => expect.objectContaining(applied)));
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 2);
    });
  });

  it('never sends a color bank whose delivery is interrupted while it waits', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      for (const id of ['active', 'waiting', 'later']) {
        await openSearchDsl.apply(gateway, buildWallpaperPublished(id));
      }
      const writes = server.count('write-refresh');
      const reads = server.count('read wallpapers/waiting');
      const release = server.hold('write-refresh wallpapers/active');
      const active = openSearchDsl.apply(gateway, colors('active'));
      await expect.poll(() => server.count('write-refresh')).toBe(writes + 1);
      const waiting = Effect.runFork(gateway.projectionStore.apply(colors('waiting')));
      await expect.poll(() => server.count('read wallpapers/waiting')).toBe(reads + 1);
      await Effect.runPromise(Fiber.interrupt(waiting));
      release();
      expect(await active).toMatchObject(applied);
      expect(await openSearchDsl.apply(gateway, colors('later'))).toMatchObject(applied);
      expect(server.count('write-refresh wallpapers/waiting')).toBe(1);
    });
  });

  it('keeps every change to one wallpaper that arrives at the same time', async () => {
    await openSearchDsl.withSearchServer(async (_server, gateway) => {
      const outcomes = await Promise.all([
        openSearchDsl.apply(gateway, buildWallpaperPublished('joined')),
        openSearchDsl.apply(gateway, buildAssetCapabilitiesAnnounced('asset-joined', '1')),
        openSearchDsl.apply(gateway, colors('joined')),
      ]);
      expect(outcomes.every(({ _tag }) => _tag === 'Success')).toBe(true);
      expect(await Effect.runPromise(gateway.read.wallpaper('joined'))).toMatchObject({
        profileId: 'owner-joined',
        asset: { id: 'asset-joined' },
      });
      expect(await openSearchDsl.apply(gateway, colors('joined'))).toMatchObject(unchanged);
    });
  });

  it('holds later changes back until failing storage answers again', async () => {
    await openSearchDsl.withSearchServer(async (server, gateway) => {
      server.failing.add('read').add('write');
      expect(await openSearchDsl.apply(gateway, buildWallpaperPublished('failed'))).toMatchObject(
        unavailable
      );
      const held = [buildWallpaperPublished('failed'), buildWallpaperPublished('held')].map(
        (change) => openSearchDsl.apply(gateway, change)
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
