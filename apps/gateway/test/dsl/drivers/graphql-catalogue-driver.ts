import { Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import mercurius from 'mercurius';
import type {
  Profile,
  SearchProfiles,
  SearchWallpapers,
} from '../../../src/capabilities/catalogue/index.js';
import type { ProjectionChange } from '../../../src/capabilities/projection/index.js';
import { type AssetUrls, createGraphql } from '../../../src/graphql/index.js';
import { HttpExecution, httpExecutionLayer } from '../../../src/runtime.js';
import type { AssetDeliveryCapabilities } from '../domain/assets.js';
import type { CatalogueOutcome } from '../protocols/catalogue-protocol.js';
import { httpTestLayer } from '../protocols/http-fixture.js';
import {
  browseWallpapersViaGraphql,
  type GraphqlExecutor,
  queryProfileByHandleViaGraphql,
  queryProfileViaGraphql,
  queryWallpaperViaGraphql,
  searchProfilesViaGraphql,
} from './graphql-codec.js';
import {
  createInProcessCatalogueDriver,
  type InProcessCatalogueDriver,
} from './in-process-catalogue-driver.js';
import type {
  CatalogueDomainDriver,
  DeleteWallpaperOptions,
  EventOccurrenceOptions,
  MeasureColorsOptions,
  PublishWallpaperOptions,
} from './types.js';

/**
 * Swappable CatalogueDomainDriver that executes all reads over real GraphQL HTTP
 * (Fastify + Mercurius) while writing deterministically through the in-process
 * Projection + Tombstone capabilities.
 */
export class GraphqlCatalogueDriver implements CatalogueDomainDriver {
  readonly kind = 'graphql' as const;
  private readonly execute: GraphqlExecutor;

  constructor(
    readonly app: FastifyInstance,
    readonly backing: InProcessCatalogueDriver
  ) {
    this.execute = async (query, variables) => {
      const response = await this.app.inject({
        method: 'POST',
        url: '/graphql',
        payload: variables ? { query, variables } : { query },
      });
      return { status: response.statusCode, body: response.json() };
    };
  }

  record(change: ProjectionChange) {
    return this.backing.record(change);
  }

  publishWallpaper(wallpaperId: string, options?: PublishWallpaperOptions) {
    return this.backing.publishWallpaper(wallpaperId, options);
  }

  deleteWallpaper(wallpaperId: string, options?: DeleteWallpaperOptions) {
    return this.backing.deleteWallpaper(wallpaperId, options);
  }

  announceCapabilities(
    assetId: string,
    revision = '1',
    delivery?: AssetDeliveryCapabilities | 'terminal',
    options?: EventOccurrenceOptions
  ) {
    return this.backing.announceCapabilities(assetId, revision, delivery, options);
  }

  measureColors(assetId: string, sourceId: string, options?: MeasureColorsOptions) {
    return this.backing.measureColors(assetId, sourceId, options);
  }

  publishProfile(profile: Profile, options?: EventOccurrenceOptions) {
    return this.backing.publishProfile(profile, options);
  }

  eraseProfile(profileId: string, version: number, options?: EventOccurrenceOptions) {
    return this.backing.eraseProfile(profileId, version, options);
  }

  sweepTombstones() {
    return this.backing.sweepTombstones();
  }

  getWallpaper(id: string) {
    return queryWallpaperViaGraphql(this.execute, id);
  }

  browseWallpapers(query?: SearchWallpapers) {
    return browseWallpapersViaGraphql(this.execute, query);
  }

  getProfile(id: string) {
    return queryProfileViaGraphql(this.execute, id);
  }

  getProfileByHandle(handle: string) {
    return queryProfileByHandleViaGraphql(this.execute, handle);
  }

  async getProfiles(ids: string[]): Promise<CatalogueOutcome<Array<Profile | null>>> {
    const results = await Promise.all(ids.map((id) => this.getProfile(id)));
    const profiles: Array<Profile | null> = [];
    for (const result of results) {
      if (result._tag === 'Unavailable') return result;
      profiles.push(result.value);
    }
    return { _tag: 'Ok', value: profiles };
  }

  searchProfiles(query: SearchProfiles) {
    return searchProfilesViaGraphql(this.execute, query);
  }

  close(): Promise<void> {
    return this.app.close();
  }
}

export async function createGraphqlCatalogueDriver(
  asset: Partial<AssetUrls> = {}
): Promise<GraphqlCatalogueDriver> {
  const backing = await createInProcessCatalogueDriver();
  const app = Fastify();
  const runtime = ManagedRuntime.make(
    httpExecutionLayer.pipe(
      Layer.provide(httpTestLayer(undefined, { catalogue: backing.catalogue }))
    )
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
  return new GraphqlCatalogueDriver(app, backing);
}
