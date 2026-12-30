import { it as effectIt } from '@effect/vitest';
import { Clock, Effect, Fiber } from 'effect';
import { TestClock } from 'effect/testing';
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

const { openSearch } = gatewayDsl;
/** Joins a published Wallpaper with its colors, which writes its color bank. */
const colors = (id: string): ProjectionChange =>
  buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);

describe('Concurrent wallpaper writes', drivenAdapterIntegrationTests, () => {
  it('shares refreshes between the wallpapers of a burst', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const ids = Array.from({ length: 16 }, (_, index) => `burst-${index}`);
      const release = server.hold('refresh');
      const writes = ids.map((id) => openSearch.apply(gateway, buildWallpaperPublished(id)));
      await server.waitFor(['write wallpapers', 'write-refresh wallpapers'], 16);
      release();
      openSearch.expectAllApplied(await Promise.all(writes));
      expect(server.count('refresh') + server.count('write-refresh')).toBeLessThanOrEqual(4);
    });
  });

  it('refreshes an idle publication in the same request as its write', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      openSearch.expectApplied(await openSearch.apply(gateway, buildWallpaperPublished('idle')));
      expect(server.events.filter((event) => event.endsWith(' wallpapers/idle'))).toEqual([
        'read wallpapers/idle',
        'write-refresh wallpapers/idle',
      ]);
      expect(server.count('refresh') + server.count('write-refresh')).toBe(1);
    });
  });

  it('reports a write only after a refresh that started later', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const releaseFirst = server.hold('write-refresh wallpapers/first');
      const first = openSearch.apply(gateway, buildWallpaperPublished('first'));
      await server.waitFor('write-refresh', 1);
      const release = server.hold('refresh');
      const second = openSearch.apply(gateway, buildWallpaperPublished('second'));
      await server.waitFor('refresh', 1);
      let reported = false;
      const third = openSearch.apply(gateway, buildWallpaperPublished('third')).finally(() => {
        reported = true;
      });
      await server.waitFor('write wallpapers/third', 1);
      const releaseLater = server.hold('refresh');
      release();
      openSearch.expectApplied(await second);
      await server.waitFor('refresh', 2);
      expect(reported).toBe(false);
      releaseLater();
      openSearch.expectApplied(await third);
      releaseFirst();
      openSearch.expectApplied(await first);
    });
  });

  it.each([
    ['publication', 'replayed', (id: string) => buildWallpaperPublished(id)],
    ['deletion', 'removed', (id: string) => buildWallpaperDeleted(id)],
  ])(
    'makes a stored %s searchable when its replay follows a failed refresh',
    async (_, id, change) => {
      await openSearch.withSearchServer(async (server, gateway) => {
        const release = server.hold('write-refresh wallpapers/other');
        const other = openSearch.apply(gateway, buildWallpaperPublished('other'));
        await server.waitFor('write-refresh', 1);
        server.failedShards = 1;
        openSearch.expectUnavailable(await openSearch.apply(gateway, change(id)));
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        server.failedShards = 0;
        const refreshes = server.count('refresh wallpapers');
        openSearch.expectSucceeded(await openSearch.apply(gateway, change(id)));
        expect(server.count(`write wallpapers/${id}`)).toBe(1);
        expect(server.count('refresh wallpapers')).toBe(refreshes + 1);
        release();
        openSearch.expectApplied(await other);
      });
    }
  );

  it('completes a deletion only after a refresh that started once its tombstone was stored', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const id = 'republished';
      openSearch.expectApplied(await openSearch.apply(gateway, buildWallpaperPublished(id)));
      const releaseOther = server.hold('write-refresh wallpapers/other');
      const other = openSearch.apply(gateway, buildWallpaperPublished('other'));
      await server.waitFor('write-refresh wallpapers/other', 1);
      const release = server.hold('refresh wallpapers');
      const publication = openSearch.apply(gateway, buildWallpaperPublished(id, { version: 2 }));
      await server.waitFor('refresh wallpapers', 1);
      let reported = false;
      const deletion = openSearch.apply(gateway, buildWallpaperDeleted(id)).finally(() => {
        reported = true;
      });
      await server.waitFor(`write wallpapers/${id}`, 2);
      const releaseLater = server.hold('refresh wallpapers');
      release();
      openSearch.expectApplied(await publication);
      await server.waitFor('refresh wallpapers', 2);
      expect(reported).toBe(false);
      expect(server.count('write asset-capabilities/asset-republished')).toBe(1);
      releaseLater();
      openSearch.expectApplied(await deletion);
      releaseOther();
      openSearch.expectApplied(await other);
      expect(await gateway.readWallpaper(id)).toBeNull();
    });
  });

  it('makes the color records of an Asset searchable before a deletion looks for them', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      await openSearch.apply(gateway, colors('colored'));
      expect(server.count('write-refresh asset-colors')).toBe(0);
      openSearch.expectApplied(await openSearch.apply(gateway, buildWallpaperDeleted('colored')));
      expect(server.events.filter((event) => event.endsWith(' asset-colors'))).toEqual([
        'refresh asset-colors',
        'remove asset-colors',
      ]);
    });
  });

  it('writes one color bank at a time while publications continue', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const ids = ['colored-1', 'colored-2'];
      for (const id of ids) await openSearch.apply(gateway, buildWallpaperPublished(id));
      const banks = server.count('write-refresh wallpapers/colored');
      const reads = server.count('read wallpapers/colored');
      const release = server.hold('write-refresh wallpapers/colored');
      const writes = ids.map((id) => openSearch.apply(gateway, colors(id)));
      await server.waitFor('read wallpapers/colored', reads + 2);
      await server.waitFor('write-refresh wallpapers/colored', banks + 1);
      openSearch.expectApplied(await openSearch.apply(gateway, buildWallpaperPublished('plain')));
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 1);
      release();
      openSearch.expectAllApplied(await Promise.all(writes));
      expect(server.count('write-refresh wallpapers/colored')).toBe(banks + 2);
    });
  });

  it('never sends a color bank whose delivery is interrupted while it waits', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      for (const id of ['active', 'waiting', 'later']) {
        await openSearch.apply(gateway, buildWallpaperPublished(id));
      }
      const writes = server.count('write-refresh');
      const reads = server.count('read wallpapers/waiting');
      const release = server.hold('write-refresh wallpapers/active');
      const active = openSearch.apply(gateway, colors('active'));
      await server.waitFor('write-refresh', writes + 1);
      const delivery = new AbortController();
      const waiting = openSearch.apply(gateway, colors('waiting'), { signal: delivery.signal });
      await server.waitFor('read wallpapers/waiting', reads + 1);
      // By the end of a whole publication, `waiting` has its answer and queues for the bank.
      openSearch.expectApplied(await openSearch.apply(gateway, buildWallpaperPublished('plain')));
      delivery.abort();
      await expect(waiting).rejects.toThrow('interrupted');
      release();
      openSearch.expectApplied(await active);
      openSearch.expectApplied(await openSearch.apply(gateway, colors('later')));
      expect(server.count('write-refresh wallpapers/waiting')).toBe(1);
    });
  });

  it('keeps every change to one wallpaper that arrives at the same time', async () => {
    await openSearch.withSearchServer(async (_server, gateway) => {
      const outcomes = await Promise.all([
        openSearch.apply(gateway, buildWallpaperPublished('joined')),
        openSearch.apply(gateway, buildAssetCapabilitiesAnnounced('asset-joined', '1')),
        openSearch.apply(gateway, colors('joined')),
      ]);
      for (const outcome of outcomes) openSearch.expectSucceeded(outcome);
      expect(await gateway.readWallpaper('joined')).toMatchObject({
        profileId: 'owner-joined',
        asset: { id: 'asset-joined' },
      });
      openSearch.expectUnchanged(await openSearch.apply(gateway, colors('joined')));
    });
  });

  it('holds later changes back until failing storage answers again, then stops probing', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      server.failing.add('read').add('write');
      openSearch.expectUnavailable(
        await openSearch.apply(gateway, buildWallpaperPublished('failed'))
      );
      const held = [buildWallpaperPublished('failed'), buildWallpaperPublished('held')].map(
        (change) => openSearch.apply(gateway, change)
      );
      await server.waitFor('read wallpapers/availability', 2);
      expect(server.count('read asset-capabilities/asset-held')).toBe(0);
      server.failing.clear();
      openSearch.expectAllApplied(await Promise.all(held));
      const probesAfterRecovery = server.count('read wallpapers/availability');
      openSearch.expectApplied(
        await openSearch.apply(gateway, buildWallpaperPublished('after-recovery'))
      );
      expect(server.count('read wallpapers/availability')).toBe(probesAfterRecovery);
    });
  });

  effectIt.effect(
    'holds a change for 20 seconds before letting it try again while storage stays down',
    () =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        let sleeps = 0;
        const observedClock: Clock.Clock = {
          currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
          currentTimeMillis: clock.currentTimeMillis,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          currentTimeNanos: clock.currentTimeNanos,
          sleep: (duration) =>
            Effect.suspend(() => {
              sleeps++;
              return clock.sleep(duration);
            }),
        };
        const { server, gateway } = yield* openSearch.acquireSearchServer();
        server.failing.add('read').add('write');
        openSearch.expectUnavailable(
          yield* gateway.project.record(buildWallpaperPublished('down')).pipe(Effect.result)
        );
        const held = yield* Effect.forkChild(
          gateway.project
            .record(buildWallpaperPublished('still-down'))
            .pipe(Effect.provideService(Clock.Clock, observedClock), Effect.result)
        );
        // Wait for timeoutOption('20 seconds') and the first retry sleep after probe #1.
        yield* Effect.promise(async () => {
          await expect.poll(() => sleeps).toBe(2);
        });
        yield* TestClock.adjust('19 seconds');
        // If the hold were shorter than 20 seconds, timeoutOption would interrupt probing before
        // probe #2 schedules the 3rd sleep, and asset-still-down would be read immediately.
        yield* Effect.promise(async () => {
          await expect.poll(() => sleeps).toBe(3);
        });
        expect(server.count('read asset-capabilities/asset-still-down')).toBe(0);
        expect(held.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust('1 second');
        openSearch.expectUnavailable(yield* Fiber.join(held));
        expect(server.count('read asset-capabilities/asset-still-down')).toBe(1);
      })
  );
});
