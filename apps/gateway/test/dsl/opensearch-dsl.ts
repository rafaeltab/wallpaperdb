import { Effect } from 'effect';
import { expect } from 'vitest';
import type {
  Profile,
  ProfileSearchSelection,
  SearchSelection,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
} from '../../src/capabilities/projection/index.js';
import { type AliasScope, createAliasScope } from './domain/aliases.js';
import {
  acquireScopedOpenSearch,
  LiveOpenSearchProtocol,
} from './protocols/opensearch-protocol.js';

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

export class LiveOpenSearchDsl extends LiveOpenSearchProtocol {
  aliases(prefix?: string): AliasScope {
    return createAliasScope(prefix);
  }

  expectCompleted(outcome: ProjectionOutcome) {
    expect(outcome).toEqual({ _tag: 'Completed' });
  }

  expectIgnored(outcome: ProjectionOutcome) {
    expect(outcome).toEqual({ _tag: 'Ignored' });
  }

  expectRejected(outcome: ProjectionOutcome, reason?: string) {
    if (reason !== undefined) {
      expect(outcome).toEqual({ _tag: 'Rejected', reason });
    } else {
      expect(outcome).toMatchObject({ _tag: 'Rejected' });
    }
  }

  async expectRecordedCompleted(change: ProjectionChange) {
    this.expectCompleted(await this.record(change));
  }

  async expectRecordedIgnored(change: ProjectionChange) {
    this.expectIgnored(await this.record(change));
  }

  async expectWallpaperVisible(
    id: string,
    expected?: Record<string, unknown> | Wallpaper,
    options?: { readonly exact?: boolean }
  ): Promise<Wallpaper> {
    const wallpaper = await this.readWallpaper(id);
    expect(wallpaper).not.toBeNull();
    if (wallpaper === null) throw new Error(`Expected wallpaper ${id} to be visible`);
    if (expected !== undefined) {
      if (options?.exact) {
        expect(wallpaper).toEqual(expected);
      } else {
        expect(wallpaper).toMatchObject(expected);
      }
    }
    return wallpaper;
  }

  async expectWallpaperAbsent(id: string, options?: { readonly profileId?: string }) {
    expect(await this.readWallpaper(id)).toBeNull();
    if (options?.profileId !== undefined) {
      expect(
        await this.searchWallpapers({
          size: 10,
          sortOrder: 'asc',
          profileId: options.profileId,
        })
      ).toEqual({ entries: [], total: 0 });
    }
  }

  async expectVisibleWallpapers(
    expectedIds: readonly string[],
    selection: Partial<SearchSelection> = {}
  ) {
    const batch = await this.searchWallpapers({ size: 10, sortOrder: 'asc', ...selection });
    expect(batch.entries.map(({ wallpaper }) => wallpaper.wallpaperId)).toEqual(expectedIds);
    return batch;
  }

  async expectRankedWallpapers(
    expectedIds: readonly string[],
    selection: Omit<SearchSelection, 'size' | 'sortOrder'> & {
      readonly size?: number;
      readonly sortOrder?: 'asc' | 'desc';
    }
  ) {
    const batch = await this.searchWallpapers({ size: 10, sortOrder: 'desc', ...selection });
    expect(batch.entries.map(({ wallpaper }) => wallpaper.wallpaperId)).toEqual(expectedIds);
    return batch;
  }

  async expectTombstonedWallpaper(
    id: string,
    options?: {
      readonly deletedAfterMs?: number;
      readonly checkNoIndexedFields?: boolean;
    }
  ) {
    const document = await this.readWallpaperSource(id);
    expect(document).toEqual({
      wallpaperId: id,
      deleted: true,
      deletedAt: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
    });
    if (options?.deletedAfterMs !== undefined) {
      expect(Date.parse(String(document?.deletedAt))).toBeGreaterThanOrEqual(
        options.deletedAfterMs
      );
    }
    if (options?.checkNoIndexedFields) {
      expect(await this.hasIndexedFieldsOnDeletedWallpaper(id)).toBe(false);
    }
    return document;
  }

  async expectWallpaperSourceAbsent(id: string) {
    expect(await this.readWallpaperSource(id)).toBeUndefined();
  }

  async expectColorRecordCount(assetId: string, expectedCount: number) {
    expect(await this.countColorRecords(assetId)).toBe(expectedCount);
  }

  async expectProfileVisible(
    id: string,
    expected?: Profile | Record<string, unknown>,
    options?: { readonly exact?: boolean }
  ): Promise<Profile> {
    const profile = await this.readProfile(id);
    expect(profile).not.toBeNull();
    if (profile === null) throw new Error(`Expected profile ${id} to be visible`);
    if (expected !== undefined) {
      if (options?.exact) {
        expect(profile).toEqual(expected);
      } else {
        expect(profile).toMatchObject(expected);
      }
    }
    return profile;
  }

  async expectProfileAbsent(id: string) {
    expect(await this.readProfile(id)).toBeNull();
  }

  async expectHandleResolvesTo(handle: string, expected: Profile) {
    expect(await this.readProfileByHandle(handle)).toEqual(expected);
  }

  async expectHandleUnknown(handle: string) {
    expect(await this.readProfileByHandle(handle)).toBeNull();
  }

  async expectFoundProfileIds(
    query: string,
    expectedIds: readonly string[],
    selection: Partial<ProfileSearchSelection> = {}
  ) {
    const batch = await this.searchProfiles({ query, size: 50, ...selection });
    expect(batch.entries.map(({ profile }) => profile.id)).toEqual(expectedIds);
    return batch;
  }

  async expectCatalogueUnavailable(effect: Effect.Effect<unknown, unknown>) {
    expect(await Effect.runPromise(Effect.flip(effect))).toMatchObject({
      _tag: 'CatalogueUnavailable',
    });
  }

  async expectProjectionUnavailable(effect: Effect.Effect<unknown, unknown>) {
    expect(await Effect.runPromise(Effect.flip(effect))).toMatchObject({
      _tag: 'ProjectionUnavailable',
    });
  }
}

export function acquireScopedOpenSearchDsl() {
  return Effect.map(acquireScopedOpenSearch(), (scoped) => ({
    ...scoped,
    expectWallpaperVisible: (id: string) =>
      Effect.map(scoped.adapter.read.wallpaper(id), (wallpaper) => {
        expect(wallpaper).not.toBeNull();
        return wallpaper;
      }),
    expectWallpaperAbsent: (id: string) =>
      Effect.map(scoped.adapter.read.wallpaper(id), (wallpaper) => {
        expect(wallpaper).toBeNull();
      }),
    expectColorRecordCount: (expectedCount: number) =>
      Effect.map(scoped.colorRecords(), (count) => {
        expect(count).toBe(expectedCount);
      }),
    expectAssetRecordCount: (expectedCount: number) =>
      Effect.map(scoped.assetRecords(), (count) => {
        expect(count).toBe(expectedCount);
      }),
    expectRecordedIgnored: (change: ProjectionChange) =>
      Effect.map(scoped.project.record(change), (outcome) => {
        expect(outcome).toEqual({ _tag: 'Ignored' });
      }),
    expectSweptTombstones: (count: number) =>
      Effect.map(scoped.retention.sweep(), (swept) => {
        expect(swept).toBe(count);
      }),
  }));
}
