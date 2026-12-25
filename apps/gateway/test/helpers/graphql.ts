import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';
import mercurius from 'mercurius';
import type {
  Catalogue,
  Profile,
  ProfileSearchOutcome,
  SearchOutcome,
  SearchProfiles,
  SearchWallpapers,
  Wallpaper,
} from '../../src/capabilities/catalogue/index.js';
import { CatalogueUnavailable } from '../../src/capabilities/catalogue/index.js';
import { type AssetUrls, createGraphql } from '../../src/graphql/index.js';
import { HttpExecution, httpExecutionLayer } from '../../src/runtime.js';
import { httpTestLayer } from './http-fixture.js';

export const timestamp = '2026-01-01T00:00:00.000Z';
export const wallpaper: Wallpaper = {
  wallpaperId: 'wlpr_a',
  profileId: 'profile_a',
  asset: {
    id: 'asset_a',
    capabilities: [
      {
        kind: 'original-only',
        format: 'webp',
        motion: 'static',
        range: 'sdr',
        gamut: 'srgb',
        depth: { kind: 'single', bits: 8 },
        alpha: 'opaque',
        coverage: [{ width: 1920, height: 1080, limits: null }],
      },
    ],
  },
  uploadedAt: timestamp,
  updatedAt: timestamp,
};
export const profile: Profile = {
  id: 'profile_a',
  handle: 'artist',
  displayName: 'Artist',
  biographyMarkdown: 'A biography',
  pictureAssetId: 'picture_a',
  claimGeneration: 1,
  version: 1,
  createdAt: timestamp,
  updatedAt: timestamp,
};
export const page = {
  wallpapers: [wallpaper],
  pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: 'start', endCursor: 'end' },
};
class Inbound implements Catalogue {
  calls: Array<{ operation: string; input: unknown }> = [];
  searchOutcome: SearchOutcome | CatalogueUnavailable = { _tag: 'Found', value: page };
  profileSearchOutcome: ProfileSearchOutcome | CatalogueUnavailable = {
    _tag: 'Found',
    value: { profiles: [profile], pageInfo: page.pageInfo },
  };
  wallpaperOutcome: Wallpaper | null | CatalogueUnavailable = wallpaper;
  profileOutcome: Profile | null | CatalogueUnavailable = profile;
  batchOutcome: Array<Profile | null> | CatalogueUnavailable = [profile];
  defect = false;
  search(input: SearchWallpapers) {
    return this.respond('search', input, this.searchOutcome);
  }
  searchProfiles(input: SearchProfiles) {
    return this.respond('searchProfiles', input, this.profileSearchOutcome);
  }
  wallpaper(input: string) {
    return this.respond('wallpaper', input, this.wallpaperOutcome);
  }
  profile(input: string) {
    return this.respond('profile', input, this.profileOutcome);
  }
  profileByHandle(input: string) {
    const value = this.profileOutcome;
    return this.respond(
      'profileByHandle',
      input,
      value instanceof CatalogueUnavailable || value === null
        ? value
        : {
            profile: value,
            requestedHandle: input,
            canonicalHandle: value.handle,
            isAlias: input.toLowerCase() !== value.handle,
          }
    );
  }
  profiles(input: string[]) {
    return this.respond('profiles', input, this.batchOutcome);
  }
  private respond<T>(operation: string, input: unknown, value: T | CatalogueUnavailable) {
    this.calls.push({ operation, input });
    return this.defect
      ? Effect.die(new Error('vendor secret: do not disclose'))
      : value instanceof CatalogueUnavailable
        ? Effect.fail(value)
        : Effect.succeed(value);
  }
}
/** Applications that `closeApplications` ends after a test. */
export const applications: Array<ReturnType<typeof Fastify>> = [];
export async function closeApplications() {
  await Promise.all(applications.splice(0).map((app) => app.close()));
}
export async function setup(asset: Partial<AssetUrls> = {}) {
  const inbound = new Inbound();
  const app = Fastify();
  applications.push(app);
  const runtime = ManagedRuntime.make(
    httpExecutionLayer.pipe(Layer.provide(httpTestLayer(undefined, { catalogue: inbound })))
  );
  app.addHook('onClose', () => runtime.dispose());
  const execution = await runtime.runPromise(HttpExecution);
  const graphql = createGraphql(execution, {
    assetServiceUrl: 'http://asset:3000/',
    assetPublicPath: '/asset',
    ...asset,
  });
  await app.register(mercurius, { ...graphql });
  await app.ready();
  return {
    app,
    inbound,
    graphql,
    query: async (query: string, headers: Record<string, string> = {}) => {
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        headers,
        payload: { query },
      });
      return { status: response.statusCode, body: response.json() };
    },
  };
}
