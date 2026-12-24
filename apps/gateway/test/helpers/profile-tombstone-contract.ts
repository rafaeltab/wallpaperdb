import { it } from '@effect/vitest';
import { Effect, type Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { expect } from 'vitest';
import type { Profile } from '../../src/capabilities/catalogue/index.js';
import type { ProjectCatalogue } from '../../src/capabilities/projection/index.js';
import type { TombstoneRetention } from '../../src/capabilities/tombstones/index.js';

const timestamp = '2026-01-01T00:00:00.000Z';

export function profile(id: string, version: number, overrides: Partial<Profile> = {}): Profile {
  return {
    id,
    displayName: `Name of ${id}`,
    handle: `handle-${id}`,
    claimGeneration: 1,
    biographyMarkdown: 'A biography',
    pictureAssetId: null,
    version,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}
export function published(snapshot: Profile) {
  return {
    _tag: 'ProfilePublished',
    profile: snapshot,
    occurrence: {
      source: 'wallpaperdb/profile',
      id: `${snapshot.id}-${snapshot.version}`,
      occurredAt: timestamp,
    },
  } as const;
}
export function deleted(profileId: string, version: number) {
  return {
    _tag: 'ProfileDeleted',
    profileId,
    version,
    occurrence: {
      source: 'wallpaperdb/profile',
      id: `${profileId}-${version}`,
      occurredAt: timestamp,
    },
  } as const;
}

export interface ProfileCatalogue {
  readonly project: ProjectCatalogue;
  readonly retention: TombstoneRetention;
  readonly read: (id: string) => Effect.Effect<Profile | null, unknown>;
}

/** Cases every store of Profiles and their tombstones must satisfy. Each case gets an empty store. */
export function profileTombstoneContract(
  acquire: Effect.Effect<ProfileCatalogue, never, Scope.Scope>
) {
  it.effect('does not restore a deleted Profile from redelivered snapshots', () =>
    Effect.gen(function* () {
      const { project, read } = yield* acquire;
      yield* project.record(published(profile('erased', 2)));
      expect(yield* project.record(deleted('erased', 3))).toEqual({ _tag: 'Completed' });
      expect(yield* read('erased')).toBeNull();
      for (const version of [1, 2, 3])
        expect(yield* project.record(published(profile('erased', version)))).toEqual({
          _tag: 'Ignored',
        });
      expect(yield* read('erased')).toBeNull();
    })
  );

  it.effect('rejects older snapshots of a Profile whose deletion arrived first', () =>
    Effect.gen(function* () {
      const { project, read } = yield* acquire;
      expect(yield* project.record(deleted('unseen', 3))).toEqual({ _tag: 'Completed' });
      expect(yield* project.record(published(profile('unseen', 2)))).toEqual({ _tag: 'Ignored' });
      expect(yield* read('unseen')).toBeNull();
    })
  );

  it.effect('sweeps a tombstone 14 days after it was stored, however often it is redelivered', () =>
    Effect.gen(function* () {
      const { project, retention } = yield* acquire;
      yield* project.record(deleted('swept', 3));
      yield* TestClock.adjust('10 days');
      expect(yield* project.record(deleted('swept', 3))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust('4 days');
      yield* TestClock.adjust(-1);
      expect(yield* retention.sweep()).toBe(0);
      expect(yield* project.record(published(profile('swept', 2)))).toEqual({ _tag: 'Ignored' });
      yield* TestClock.adjust(1);
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* retention.sweep()).toBe(0);
    })
  );

  it.effect('stores a new tombstone when a deletion is replayed after the sweep', () =>
    Effect.gen(function* () {
      const { project, retention, read } = yield* acquire;
      yield* project.record(deleted('replayed', 3));
      yield* TestClock.adjust('14 days');
      expect(yield* retention.sweep()).toBe(1);
      expect(yield* project.record(deleted('replayed', 3))).toEqual({ _tag: 'Completed' });
      expect(yield* project.record(published(profile('replayed', 2)))).toEqual({ _tag: 'Ignored' });
      expect(yield* read('replayed')).toBeNull();
      expect(yield* retention.sweep()).toBe(0);
      yield* TestClock.adjust('14 days');
      expect(yield* retention.sweep()).toBe(1);
    })
  );

  it.effect('keeps published Profiles when it sweeps', () =>
    Effect.gen(function* () {
      const { project, retention, read } = yield* acquire;
      const snapshot = profile('kept', 1);
      yield* project.record(published(snapshot));
      yield* TestClock.adjust('365 days');
      expect(yield* retention.sweep()).toBe(0);
      expect(yield* read('kept')).toEqual(snapshot);
    })
  );
}
