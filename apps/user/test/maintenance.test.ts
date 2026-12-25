import { Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  Maintenance,
  MaintenanceFailure,
  MaintenanceStore,
  ProfileEvents,
  WallpaperHistory,
  maintenanceLayer,
} from '../src/capabilities/maintenance/index.js';
import { Profiles, ProfileUnavailable } from '../src/capabilities/profile/index.js';
import { unusedWallpaperHistory } from './helpers/maintenance.js';
import { capabilityTests } from './helpers/tags.js';

const unused = () => Effect.die('Unexpected Profile command');
const profiles: Profiles = {
  ensure: unused,
  changeHandle: unused,
  reactivateAlias: unused,
  scheduleAliasExpiry: unused,
  expireAliasImmediately: unused,
  updateDetails: unused,
  removePicture: unused,
  listPublic: unused,
  expireDueAlias: () => Effect.succeed(false),
};

it(
  'records publication only after broker acceptance and retries the original durable event',
  capabilityTests,
  async () => {
    const pending = new Set(['event-1', 'event-2']);
    const attempted: string[] = [];
    let unavailable = true;
    const runtime = ManagedRuntime.make(
      maintenanceLayer({ retentionDays: 30 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MaintenanceStore, {
              dueAliases: () => Effect.succeed([]),
              removeWallpaperOwnership: () => Effect.die('unexpected'),
              forgetDeletedWallpapers: () => Effect.die('unexpected'),
              recordWallpaperOwnership: () => Effect.void,
              recordAssetCapabilities: () => Effect.void,
              expiredEvents: () => Effect.succeed([]),
              deleteExpiredEvent: () => Effect.succeed(false),
              prunePublishedAttachments: () => Effect.succeed(0),
              pendingEvents: () =>
                Effect.succeed([...pending].map((id) => ({ id, createdAt: new Date(0) }))),
              markPublished: (id) =>
                Effect.sync(() => {
                  pending.delete(id);
                }),
            }),
            unusedWallpaperHistory,
            Layer.succeed(ProfileEvents, {
              publish: (id) =>
                Effect.suspend(() => {
                  attempted.push(id);
                  return id === 'event-1' && unavailable
                    ? Effect.fail(
                        new MaintenanceFailure({ operation: 'publish', cause: 'offline' })
                      )
                    : Effect.void;
                }),
            }),
            Layer.succeed(Profiles, profiles)
          )
        )
      )
    );
    try {
      expect(
        await runtime.runPromise(Effect.flatMap(Maintenance, (service) => service.publishPending()))
      ).toEqual({ completed: 1, failed: 1 });
      expect([...pending]).toEqual(['event-1']);
      unavailable = false;
      expect(
        await runtime.runPromise(Effect.flatMap(Maintenance, (service) => service.publishPending()))
      ).toEqual({ completed: 1, failed: 0 });
      expect(attempted).toEqual(['event-1', 'event-2', 'event-1']);
      expect([...pending]).toEqual([]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'advances evidence cleanup beyond failures, wraps for retry, and uses the configured rolling cutoff',
  capabilityTests,
  async () => {
    const pending = new Set(
      Array.from({ length: 102 }, (_, index) => `event-${String(index).padStart(3, '0')}`)
    );
    const cutoffs: string[] = [];
    let failing = true;
    const runtime = ManagedRuntime.make(
      maintenanceLayer({ retentionDays: 30 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MaintenanceStore, {
              dueAliases: () => Effect.succeed([]),
              removeWallpaperOwnership: () => Effect.die('unexpected'),
              forgetDeletedWallpapers: () => Effect.die('unexpected'),
              recordWallpaperOwnership: () => Effect.void,
              recordAssetCapabilities: () => Effect.void,
              pendingEvents: () => Effect.succeed([]),
              markPublished: () => Effect.void,
              expiredEvents: (cutoff, after) =>
                Effect.sync(() => {
                  cutoffs.push(cutoff.toISOString());
                  return [...pending]
                    .filter((id) => !after || id > after.id)
                    .slice(0, 100)
                    .map((id) => ({ id, createdAt: new Date(0) }));
                }),
              prunePublishedAttachments: () => Effect.succeed(0),
              deleteExpiredEvent: (id) =>
                Effect.suspend(() =>
                  id === 'event-000' && failing
                    ? Effect.fail(
                        new MaintenanceFailure({ operation: 'delete', cause: 'unavailable' })
                      )
                    : Effect.sync(() => pending.delete(id))
                ),
            }),
            unusedWallpaperHistory,
            Layer.succeed(ProfileEvents, { publish: () => Effect.void }),
            Layer.succeed(Profiles, profiles)
          )
        )
      )
    );
    try {
      const cleanup = Effect.flatMap(Maintenance, (service) =>
        service.cleanupEvents(new Date('2030-01-31T00:00:00.000Z'))
      );
      expect(await runtime.runPromise(cleanup)).toEqual({ deleted: 99, failed: 1 });
      expect(await runtime.runPromise(cleanup)).toEqual({ deleted: 2, failed: 0 });
      expect([...pending]).toEqual(['event-000']);
      failing = false;
      expect(await runtime.runPromise(cleanup)).toEqual({ deleted: 1, failed: 0 });
      expect(cutoffs).toEqual([
        '2030-01-01T00:00:00.000Z',
        '2030-01-01T00:00:00.000Z',
        '2030-01-01T00:00:00.000Z',
      ]);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'expires due claims independently and drains only the current claim when stopping',
  capabilityTests,
  async () => {
    const attempted: string[] = [];
    let stopping = false;
    const runtime = ManagedRuntime.make(
      maintenanceLayer({ retentionDays: 30 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MaintenanceStore, {
              pendingEvents: () => Effect.succeed([]),
              markPublished: () => Effect.void,
              expiredEvents: () => Effect.succeed([]),
              deleteExpiredEvent: () => Effect.succeed(false),
              prunePublishedAttachments: () => Effect.succeed(0),
              removeWallpaperOwnership: () => Effect.die('unexpected'),
              forgetDeletedWallpapers: () => Effect.die('unexpected'),
              recordWallpaperOwnership: () => Effect.void,
              recordAssetCapabilities: () => Effect.void,
              dueAliases: () =>
                Effect.succeed(
                  ['broken', 'completed', 'skipped'].map((handle) => ({
                    handle,
                    profileId: handle,
                    claimGeneration: 7,
                    expiresAt: new Date(0),
                  }))
                ),
            }),
            unusedWallpaperHistory,
            Layer.succeed(ProfileEvents, { publish: () => Effect.void }),
            Layer.succeed(Profiles, {
              ...profiles,
              expireDueAlias: (claim) =>
                Effect.suspend(() => {
                  attempted.push(claim.handle);
                  if (claim.handle === 'broken')
                    return Effect.fail(
                      new ProfileUnavailable({ operation: 'expire', cause: 'offline' })
                    );
                  stopping = true;
                  return Effect.succeed(true);
                }),
            })
          )
        )
      )
    );
    try {
      expect(
        await runtime.runPromise(
          Effect.flatMap(Maintenance, (service) =>
            service.expireAliases(new Date(), () => stopping)
          )
        )
      ).toEqual({ completed: 1, failed: 1 });
      expect(attempted).toEqual(['broken', 'completed']);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'publishes beyond a full poisoned batch and retries ambiguous completion with the same occurrence',
  capabilityTests,
  async () => {
    const pending = new Set(
      Array.from({ length: 101 }, (_, index) => `event-${String(index).padStart(3, '0')}`)
    );
    const accepted = new Set<string>();
    let lostAck = true;
    const runtime = ManagedRuntime.make(
      maintenanceLayer({ retentionDays: 30 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MaintenanceStore, {
              dueAliases: () => Effect.succeed([]),
              expiredEvents: () => Effect.succeed([]),
              deleteExpiredEvent: () => Effect.succeed(false),
              prunePublishedAttachments: () => Effect.succeed(0),
              removeWallpaperOwnership: () => Effect.die('unexpected'),
              forgetDeletedWallpapers: () => Effect.die('unexpected'),
              recordWallpaperOwnership: () => Effect.void,
              recordAssetCapabilities: () => Effect.void,
              pendingEvents: (after) =>
                Effect.succeed(
                  [...pending]
                    .filter((id) => !after || id > after.id)
                    .slice(0, 100)
                    .map((id) => ({ id, createdAt: new Date(0) }))
                ),
              markPublished: (id) =>
                Effect.suspend(() => {
                  if (lostAck) {
                    lostAck = false;
                    return Effect.fail(
                      new MaintenanceFailure({
                        operation: 'mark-published',
                        cause: 'ambiguous commit',
                      })
                    );
                  }
                  pending.delete(id);
                  return Effect.void;
                }),
            }),
            unusedWallpaperHistory,
            Layer.succeed(ProfileEvents, {
              publish: (id) =>
                id < 'event-100'
                  ? Effect.fail(
                      new MaintenanceFailure({ operation: 'publish', cause: 'invalid event' })
                    )
                  : Effect.sync(() => {
                      accepted.add(id);
                    }),
            }),
            Layer.succeed(Profiles, profiles)
          )
        )
      )
    );
    try {
      const publish = Effect.flatMap(Maintenance, (maintenance) => maintenance.publishPending());
      expect(await runtime.runPromise(publish)).toEqual({ completed: 0, failed: 100 });
      expect(await runtime.runPromise(publish)).toEqual({ completed: 0, failed: 1 });
      expect([...accepted]).toEqual(['event-100']);
      expect(await runtime.runPromise(publish)).toEqual({ completed: 0, failed: 100 });
      expect(await runtime.runPromise(publish)).toEqual({ completed: 1, failed: 0 });
      expect([...accepted]).toEqual(['event-100']);
      expect(pending.size).toBe(100);
    } finally {
      await runtime.dispose();
    }
  }
);

it(
  'remembers a deleted Wallpaper until its publication cannot be replayed any more',
  capabilityTests,
  async () => {
    const removed: [string, Date][] = [];
    const cutoffs: Date[] = [];
    let oldest: Date | null = new Date('2030-01-29T00:00:00.000Z');
    const unexpected = () => Effect.die('Unexpected maintenance operation');
    const runtime = ManagedRuntime.make(
      maintenanceLayer({ retentionDays: 30 }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(MaintenanceStore, {
              dueAliases: unexpected,
              pendingEvents: unexpected,
              markPublished: unexpected,
              expiredEvents: unexpected,
              deleteExpiredEvent: unexpected,
              prunePublishedAttachments: unexpected,
              recordWallpaperOwnership: unexpected,
              recordAssetCapabilities: unexpected,
              removeWallpaperOwnership: (wallpaperId, at) =>
                Effect.sync(() => void removed.push([wallpaperId, at])),
              forgetDeletedWallpapers: (cutoff) => Effect.sync(() => void cutoffs.push(cutoff)),
            }),
            Layer.succeed(WallpaperHistory, { oldest: () => Effect.sync(() => oldest) }),
            Layer.succeed(ProfileEvents, { publish: unexpected }),
            Layer.succeed(Profiles, profiles)
          )
        )
      )
    );
    try {
      const before = Date.now();
      await runtime.runPromise(Maintenance.use((service) => service.wallpaperDeleted('wp_1')));
      const [[wallpaperId, at] = []] = removed;
      expect(wallpaperId).toBe('wp_1');
      expect(at?.getTime()).toBeGreaterThanOrEqual(before);
      const forget = () =>
        runtime.runPromise(Maintenance.use((service) => service.forgetDeletedWallpapers()));
      await forget();
      oldest = null;
      const empty = Date.now();
      await forget();
      const [oldestCutoff, emptyCutoff] = cutoffs;
      expect(oldestCutoff).toEqual(new Date('2030-01-01T00:00:00.000Z'));
      const day = 86_400_000;
      expect(emptyCutoff?.getTime()).toBeGreaterThanOrEqual(empty - 28 * day);
      expect(emptyCutoff?.getTime()).toBeLessThanOrEqual(Date.now() - 28 * day);
    } finally {
      await runtime.dispose();
    }
  }
);
