import { Effect } from 'effect';
import { expect } from 'vitest';
import type {
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
} from '../../src/capabilities/catalogue/index.js';
import {
  type CatalogueOutcome,
  type CatalogueProtocol,
  createInProcessCatalogueEffect,
  createInProcessCatalogueProtocol,
  type InProcessCatalogueProtocol,
} from './protocols/catalogue-protocol.js';

export class CatalogueDsl<P extends CatalogueProtocol = CatalogueProtocol> {
  constructor(readonly driver: P) {}

  browse(query: SearchWallpapers = {}) {
    return this.driver.searchWallpapers(query);
  }

  discoverProfiles(query: SearchProfiles) {
    return this.driver.searchProfiles(query);
  }

  findWallpaper(id: string) {
    return this.driver.getWallpaper(id);
  }

  findProfile(id: string) {
    return this.driver.getProfile(id);
  }

  lookupHandle(handle: string) {
    return this.driver.getProfileByHandle(handle);
  }

  findProfiles(ids: string[]) {
    return this.driver.getProfiles(ids);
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
}

export const catalogueDsl = {
  async inProcess(): Promise<CatalogueDsl<InProcessCatalogueProtocol>> {
    return new CatalogueDsl(await createInProcessCatalogueProtocol());
  },
  inProcessEffect(): Effect.Effect<CatalogueDsl<InProcessCatalogueProtocol>> {
    return Effect.map(createInProcessCatalogueEffect(), (driver) => new CatalogueDsl(driver));
  },
  withProtocol<P extends CatalogueProtocol>(driver: P): CatalogueDsl<P> {
    return new CatalogueDsl(driver);
  },
};
