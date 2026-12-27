import { expect } from 'vitest';
import type {
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
} from '../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import type { AssetDeliveryCapabilities } from './domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfileDeleted,
  buildProfilePublished,
  buildWallpaperDeleted,
  buildWallpaperPublished,
} from './domain/events.js';
import type {
  CatalogueDomainDriver,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
  ScopedCatalogueDriver,
} from './drivers/types.js';
import type { CatalogueOutcome } from './protocols/catalogue-protocol.js';
import type { ProjectionResult } from './protocols/projection-protocol.js';

export class CatalogueDomainDsl<D extends CatalogueDomainDriver = CatalogueDomainDriver> {
  constructor(readonly driver: D) {}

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
    const assetId = options.assetId ?? `asset-${wallpaperId}`;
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
}
