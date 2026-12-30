import { Effect, Layer } from 'effect';
import { expect } from 'vitest';
import {
  Catalogue,
  CatalogueRead,
  catalogueLayer,
  type Profile,
  type ProfileSearchSelection,
  type SearchSelection,
  type SearchWallpapers,
  type Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
} from '../../src/capabilities/projection/index.js';
import { type AliasScope, createAliasScope } from './domain/aliases.js';
import { aliasSearchStore, type SearchStore } from './drivers/aliased-search-store.js';
import { expectVisible, type MatchOptions } from './expectations.js';
import { signedCursorAdapter } from './protocols/cursor-protocol.js';
import {
  acquireEmptiedOpenSearch,
  LiveOpenSearchProtocol,
} from './protocols/opensearch-protocol.js';
import { ProjectedStoreClient } from './protocols/search-client.js';

const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

/**
 * One test's view of a live store that other tests write to as well. IDs and Handles are logical
 * names; stored documents are physical, so name their IDs through `aliases`.
 */
export class AliasedOpenSearchDsl extends ProjectedStoreClient {
  constructor(
    private readonly live: LiveOpenSearchProtocol,
    readonly aliases: AliasScope
  ) {
    super(() => aliasSearchStore(live.fixture, aliases));
  }

  /** The same scope, read and written through another connection to the store. */
  through(store: SearchStore) {
    return new ProjectedStoreClient(() => aliasSearchStore(store, this.aliases));
  }

  /** Searches through the Catalogue capability, which issues the page cursors. */
  browseCatalogue(query: SearchWallpapers) {
    return Effect.runPromise(
      Catalogue.use((catalogue) => catalogue.search(query)).pipe(
        Effect.provide(
          catalogueLayer().pipe(
            Layer.provide([Layer.succeed(CatalogueRead, this.read), signedCursorAdapter()])
          )
        )
      )
    );
  }

  index(name: string) {
    return this.live.search.index(this.aliases.index(name));
  }

  async recordAll(changes: readonly ProjectionChange[]) {
    for (const change of changes) await this.record(change);
  }

  readWallpaperSource(id: string, index = this.live.options.wallpaperIndex) {
    return this.live.readSource(index, this.aliases.wallpaper(id));
  }

  readAssetSource(assetId: string) {
    return this.live.readSource(
      this.live.options.assetCapabilitiesIndex,
      this.aliases.asset(assetId)
    );
  }

  indexWallpaperDocument(
    id: string,
    body: Record<string, unknown>,
    options: { readonly index?: string; readonly refresh?: boolean } = {}
  ) {
    const { index = this.live.options.wallpaperIndex, refresh } = options;
    return this.live.indexDocument(index, this.aliases.wallpaper(id), body, { refresh });
  }

  deleteWallpaperDocument(id: string) {
    return this.live.deleteDocument(this.live.options.wallpaperIndex, this.aliases.wallpaper(id));
  }

  readColorUtilityBank(wallpaperId: string) {
    return this.live.readColorUtilityBank(this.aliases.wallpaper(wallpaperId));
  }

  async executeReferenceColorRanking(
    body: Record<string, unknown>,
    options: Parameters<LiveOpenSearchProtocol['executeReferenceColorRanking']>[1]
  ) {
    const ranking = await this.live.executeReferenceColorRanking(body, {
      ...options,
      profileId: this.aliases.profile(options.profileId),
    });
    return {
      ...ranking,
      hits: ranking.hits.map(({ id, score }) => ({ id: this.aliases.unaliasWallpaper(id), score })),
    };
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
    options?: MatchOptions
  ): Promise<Wallpaper> {
    return expectVisible(await this.readWallpaper(id), `wallpaper ${id}`, expected, options);
  }

  async expectWallpaperAbsent(id: string, options?: { readonly profileId?: string }) {
    expect(await this.readWallpaper(id)).toBeNull();
    if (options?.profileId !== undefined) {
      expect(await this.searchWallpapers({ profileId: options.profileId })).toEqual({
        entries: [],
        total: 0,
      });
    }
  }

  async expectVisibleWallpapers(
    expectedIds: readonly string[],
    selection: Partial<SearchSelection> = {}
  ) {
    const batch = await this.searchWallpapers(selection);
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
    const batch = await this.searchWallpapers({ sortOrder: 'desc', ...selection });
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
      wallpaperId: this.aliases.wallpaper(id),
      deleted: true,
      deletedAt: expect.stringMatching(ISO_TIMESTAMP_PATTERN),
    });
    if (options?.deletedAfterMs !== undefined) {
      expect(Date.parse(String(document?.deletedAt))).toBeGreaterThanOrEqual(
        options.deletedAfterMs
      );
    }
    if (options?.checkNoIndexedFields) {
      expect(await this.live.hasIndexedFieldsOnDeletedWallpaper(this.aliases.wallpaper(id))).toBe(
        false
      );
    }
    return document;
  }

  async expectWallpaperSourceAbsent(id: string) {
    expect(await this.readWallpaperSource(id)).toBeUndefined();
  }

  async expectColorRecordCount(assetId: string, expectedCount: number) {
    expect(await this.live.countColorRecords(this.aliases.asset(assetId))).toBe(expectedCount);
  }

  async expectProfileVisible(
    id: string,
    expected?: Profile | Record<string, unknown>,
    options?: MatchOptions
  ): Promise<Profile> {
    return expectVisible(await this.readProfile(id), `profile ${id}`, expected, options);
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
    const batch = await this.searchProfiles(query, selection);
    expect(batch.entries.map(({ profile }) => profile.id)).toEqual(expectedIds);
    return batch;
  }

  async expectCatalogueUnavailable(read: Promise<unknown>) {
    await expect(read).rejects.toMatchObject({ _tag: 'CatalogueUnavailable' });
  }

  async expectProjectionUnavailable(write: Promise<unknown>) {
    await expect(write).rejects.toMatchObject({ _tag: 'ProjectionUnavailable' });
  }
}

export class LiveOpenSearchDsl extends LiveOpenSearchProtocol {
  scoped() {
    return new AliasedOpenSearchDsl(this, createAliasScope());
  }

  /** Runs with this store to itself. Every use starts with an empty one. */
  emptied() {
    return acquireEmptiedOpenSearchDsl(this);
  }
}

function acquireEmptiedOpenSearchDsl(store: LiveOpenSearchProtocol) {
  return Effect.map(acquireEmptiedOpenSearch(store), (scoped) => ({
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
      Effect.map(scoped.project.sweepTombstones(), (swept) => {
        expect(swept).toBe(count);
      }),
  }));
}
