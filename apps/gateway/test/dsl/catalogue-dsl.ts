import { Effect } from 'effect';
import { expect } from 'vitest';
import type {
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import type {
  ProjectionChange,
  ProjectionOutcome,
} from '../../src/capabilities/projection/index.js';
import { type AliasScope, createAliasScope } from './domain/aliases.js';
import type { AssetDeliveryCapabilities } from './domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfileDeleted,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './domain/events.js';
import { AliasedCatalogueDriver } from './drivers/aliased-catalogue-driver.js';
import type {
  CatalogueDomainDriver,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
  ScopedCatalogueDriver,
} from './drivers/types.js';
import type { CatalogueOutcome, ProfileByHandleLookup } from './protocols/catalogue-protocol.js';
import type { ProjectionResult } from './protocols/projection-protocol.js';

export interface ExpectedHandleResolution {
  readonly profileId?: string;
  readonly canonicalHandle?: string;
  readonly isAlias?: boolean;
  readonly requestedHandle?: string;
  readonly profile?: Profile | Record<string, unknown>;
}

export type AliasedCatalogueDomainDsl<D extends CatalogueDomainDriver = CatalogueDomainDriver> =
  CatalogueDomainDsl<AliasedCatalogueDriver<D>> & {
    readonly aliases: AliasScope;
  };

export class CatalogueDomainDsl<D extends CatalogueDomainDriver = CatalogueDomainDriver> {
  constructor(
    readonly driver: D,
    readonly aliases?: AliasScope
  ) {}

  scoped(aliases = createAliasScope()): AliasedCatalogueDomainDsl<D> {
    return new CatalogueDomainDsl(
      new AliasedCatalogueDriver(this.driver, aliases),
      aliases
    ) as AliasedCatalogueDomainDsl<D>;
  }

  record(change: ProjectionChange) {
    return this.driver.record(change);
  }

  publishWallpaper(wallpaperId: string, options?: PublishWallpaperOptions) {
    return this.driver.publishWallpaper(wallpaperId, options);
  }

  async publishDeliverableWallpaper(
    wallpaperId: string,
    options: PublishWallpaperOptions & {
      readonly revision?: string;
      readonly delivery?: AssetDeliveryCapabilities;
    } = {}
  ): Promise<ProjectionResult> {
    const assetId = options.assetId ?? (this.aliases ? wallpaperId : `asset-${wallpaperId}`);
    await this.driver.announceCapabilities(
      assetId,
      options.revision ?? '1',
      options.delivery,
      options.occurredAt ? { occurredAt: options.occurredAt } : undefined
    );
    return this.driver.publishWallpaper(wallpaperId, { ...options, assetId });
  }

  deleteWallpaper(wallpaperId: string, options?: DeleteWallpaperOptions) {
    return this.driver.deleteWallpaper(wallpaperId, options);
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ) {
    return this.driver.announceCapabilities(assetId, revision, delivery, options);
  }

  measureColors(assetId: string, sourceId: string, options?: MeasureColorsOptions) {
    return this.driver.measureColors(assetId, sourceId, options);
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions) {
    return this.driver.publishProfile(profile, options);
  }

  eraseProfile(profileId: string, version: number, options?: EventOccurrenceOptions) {
    return this.driver.eraseProfile(profileId, version, options);
  }

  sweepTombstones() {
    return this.driver.sweepTombstones();
  }

  getWallpaper(id: string) {
    return this.driver.getWallpaper(id);
  }

  browseWallpapers(query: SearchWallpapers = {}) {
    return this.driver.browseWallpapers(query);
  }

  getProfile(id: string) {
    return this.driver.getProfile(id);
  }

  getProfileByHandle(handle: string) {
    return this.driver.getProfileByHandle(handle);
  }

  getProfiles(ids: string[]) {
    return this.driver.getProfiles(ids);
  }

  searchProfiles(query: SearchProfiles) {
    return this.driver.searchProfiles(query);
  }

  close(): Promise<void> {
    return this.driver.close ? this.driver.close() : Promise.resolve();
  }

  expectFoundWallpapers(outcome: CatalogueOutcome<SearchOutcome>) {
    expect(outcome._tag).toBe('Ok');
    if (outcome._tag !== 'Ok') throw new Error('Expected catalogue response');
    expect(outcome.value._tag).toBe('Found');
    if (outcome.value._tag !== 'Found') throw new Error('Expected a wallpaper page');
    return outcome.value.value;
  }

  expectFoundProfiles(outcome: CatalogueOutcome<ProfileSearchOutcome>) {
    expect(outcome._tag).toBe('Ok');
    if (outcome._tag !== 'Ok') throw new Error('Expected catalogue response');
    expect(outcome.value._tag).toBe('Found');
    if (outcome.value._tag !== 'Found') throw new Error('Expected a profile page');
    return outcome.value.value;
  }

  expectInvalidSearch(
    outcome: CatalogueOutcome<SearchOutcome | ProfileSearchOutcome>,
    reason?: string
  ) {
    expect(outcome._tag).toBe('Ok');
    if (outcome._tag !== 'Ok') throw new Error('Expected catalogue response');
    if (reason !== undefined) {
      expect(outcome.value).toEqual({ _tag: 'InvalidSearch', reason });
    } else {
      expect(outcome.value).toMatchObject({ _tag: 'InvalidSearch' });
    }
  }

  expectInvalidCursor(outcome: CatalogueOutcome<SearchOutcome | ProfileSearchOutcome>) {
    expect(outcome).toEqual({ _tag: 'Ok', value: { _tag: 'InvalidCursor' } });
  }

  expectUnavailable<A>(outcome: CatalogueOutcome<A>) {
    expect(outcome._tag).toBe('Unavailable');
  }

  expectValue<A>(outcome: CatalogueOutcome<A>): A {
    expect(outcome._tag).toBe('Ok');
    if (outcome._tag !== 'Ok') throw new Error('Expected catalogue value');
    return outcome.value;
  }

  expectCompleted(result: ProjectionResult) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Completed' } });
  }

  expectIgnored(result: ProjectionResult) {
    expect(result).toEqual({ _tag: 'Ok', outcome: { _tag: 'Ignored' } });
  }

  async expectWallpaperVisible(
    id: string,
    expected?: Record<string, unknown> | Wallpaper,
    options?: { readonly exact?: boolean }
  ): Promise<Wallpaper> {
    const wallpaper = this.expectValue(await this.getWallpaper(id));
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

  async expectWallpaperAbsent(id: string): Promise<void> {
    expect(this.expectValue(await this.getWallpaper(id))).toBeNull();
  }

  async expectVisibleWallpapers(expectedIds: readonly string[], query: SearchWallpapers = {}) {
    const page = this.expectFoundWallpapers(await this.browseWallpapers(query));
    expect(page.wallpapers.map((item) => item.wallpaperId)).toEqual(expectedIds);
    return page;
  }

  async expectProfileVisible(
    id: string,
    expected?: Record<string, unknown> | Profile,
    options?: { readonly exact?: boolean }
  ): Promise<Profile> {
    const profile = this.expectValue(await this.getProfile(id));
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

  async expectProfileAbsent(id: string): Promise<void> {
    expect(this.expectValue(await this.getProfile(id))).toBeNull();
  }

  async expectHandleResolvesTo(
    handle: string,
    expected: ExpectedHandleResolution,
    options?: { readonly exact?: boolean }
  ): Promise<NonNullable<ProfileByHandleLookup>> {
    const found = this.expectValue(await this.getProfileByHandle(handle));
    expect(found).not.toBeNull();
    if (found === null) throw new Error(`Expected handle ${handle} to resolve`);
    const expectedObject: Record<string, unknown> = {
      ...(expected.canonicalHandle !== undefined
        ? { canonicalHandle: expected.canonicalHandle }
        : {}),
      ...(expected.isAlias !== undefined ? { isAlias: expected.isAlias } : {}),
      ...(expected.requestedHandle !== undefined
        ? { requestedHandle: expected.requestedHandle }
        : {}),
      ...(expected.profile !== undefined || expected.profileId !== undefined
        ? {
            profile: {
              ...(expected.profileId !== undefined ? { id: expected.profileId } : {}),
              ...expected.profile,
            },
          }
        : {}),
    };
    if (options?.exact) {
      expect(found).toEqual(expectedObject);
    } else {
      expect(found).toMatchObject(expectedObject);
    }
    return found;
  }

  async expectHandleUnknown(handle: string): Promise<void> {
    expect(this.expectValue(await this.getProfileByHandle(handle))).toBeNull();
  }

  async expectProfileSearchContains(query: SearchProfiles, profileId: string) {
    const page = this.expectFoundProfiles(await this.searchProfiles(query));
    expect(page.profiles.map((item) => item.id)).toContain(profileId);
    return page;
  }

  async expectProfileSearchExcludes(query: SearchProfiles, profileId: string) {
    const page = this.expectFoundProfiles(await this.searchProfiles(query));
    expect(page.profiles.map((item) => item.id)).not.toContain(profileId);
    return page;
  }
}

export class ScopedCatalogueDsl {
  constructor(readonly driver: ScopedCatalogueDriver) {}

  record(change: ProjectionChange) {
    return this.driver.record(change);
  }

  publishWallpaper(wallpaperId: string, options?: PublishWallpaperOptions) {
    return this.driver.record(buildWallpaperPublished(wallpaperId, options));
  }

  deleteWallpaper(wallpaperId: string, options?: DeleteWallpaperOptions) {
    return this.driver.record(buildWallpaperDeleted(wallpaperId, options));
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ) {
    return this.driver.record(
      buildAssetCapabilitiesAnnounced(assetId, revision, delivery, options)
    );
  }

  measureColors(assetId: string, sourceId: string, options?: MeasureColorsOptions) {
    const base = buildAssetColorsMeasured(assetId, sourceId, options);
    return this.driver.record(
      options?.descriptor ? { ...base, descriptor: options.descriptor } : base
    );
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions) {
    return this.driver.record(buildProfilePublished(profile, options));
  }

  eraseProfile(profileId: string, version: number, options?: EventOccurrenceOptions) {
    return this.driver.record(buildProfileDeleted(profileId, version, options));
  }

  getWallpaper(id: string) {
    return this.driver.getWallpaper(id);
  }

  getProfile(id: string) {
    return this.driver.getProfile(id);
  }

  sweepTombstones() {
    return this.driver.sweepTombstones();
  }

  expectCompleted(outcome: ProjectionOutcome) {
    expect(outcome).toEqual({ _tag: 'Completed' });
  }

  expectIgnored(outcome: ProjectionOutcome) {
    expect(outcome).toEqual({ _tag: 'Ignored' });
  }

  expectWallpaperVisible(id: string) {
    return Effect.map(this.getWallpaper(id), (wallpaper) => {
      expect(wallpaper).not.toBeNull();
      return wallpaper;
    });
  }

  expectWallpaperAbsent(id: string) {
    return Effect.map(this.getWallpaper(id), (wallpaper) => {
      expect(wallpaper).toBeNull();
    });
  }

  expectProfileVisible(id: string, expected?: Profile) {
    return Effect.map(this.getProfile(id), (profile) => {
      if (expected !== undefined) {
        expect(profile).toEqual(expected);
      } else {
        expect(profile).not.toBeNull();
      }
      return profile;
    });
  }

  expectProfileAbsent(id: string) {
    return Effect.map(this.getProfile(id), (profile) => {
      expect(profile).toBeNull();
    });
  }

  expectSweptTombstones(count: number) {
    return Effect.map(this.sweepTombstones(), (swept) => {
      expect(swept).toBe(count);
    });
  }
}
