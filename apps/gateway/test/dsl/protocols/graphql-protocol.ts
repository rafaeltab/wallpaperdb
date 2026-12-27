import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import mercurius from 'mercurius';
import { expect } from 'vitest';
import {
  type Catalogue,
  CatalogueUnavailable,
  type Profile,
  type ProfileSearchOutcome,
  type SearchOutcome,
  type SearchProfiles,
  type SearchWallpapers,
  type Wallpaper,
} from '../../../src/capabilities/catalogue/index.js';
import { type AssetUrls, createGraphql } from '../../../src/graphql/index.js';
import type { HttpConfig } from '../../../src/http/index.js';
import { HttpExecution, httpExecutionLayer } from '../../../src/runtime.js';
import { createTestHttpApp, httpConfig, httpTestLayer } from '../../helpers/http-fixture.js';
import { DEFAULT_TIMESTAMP } from '../domain/catalogue.js';
import {
  createInProcessCatalogueProtocol,
  type InProcessCatalogueProtocol,
} from './catalogue-protocol.js';

export const sampleGraphqlWallpaper: Wallpaper = {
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
  uploadedAt: DEFAULT_TIMESTAMP,
  updatedAt: DEFAULT_TIMESTAMP,
};

export const sampleGraphqlProfile: Profile = {
  id: 'profile_a',
  handle: 'artist',
  displayName: 'Artist',
  biographyMarkdown: 'A biography',
  pictureAssetId: 'asset_a',
  claimGeneration: 1,
  version: 1,
  createdAt: DEFAULT_TIMESTAMP,
  updatedAt: DEFAULT_TIMESTAMP,
};

export const sampleGraphqlPage = {
  wallpapers: [sampleGraphqlWallpaper],
  pageInfo: { hasNextPage: true, hasPreviousPage: false, startCursor: 'start', endCursor: 'end' },
};

export interface RecordedCatalogueCall {
  readonly operation: string;
  readonly input: unknown;
}

export class ControlledCatalogueInbound implements Catalogue {
  calls: RecordedCatalogueCall[] = [];
  searchOutcome: SearchOutcome | CatalogueUnavailable = { _tag: 'Found', value: sampleGraphqlPage };
  profileSearchOutcome: ProfileSearchOutcome | CatalogueUnavailable = {
    _tag: 'Found',
    value: { profiles: [sampleGraphqlProfile], pageInfo: sampleGraphqlPage.pageInfo },
  };
  wallpaperOutcome: Wallpaper | null | CatalogueUnavailable = sampleGraphqlWallpaper;
  profileOutcome: Profile | null | CatalogueUnavailable = sampleGraphqlProfile;
  batchOutcome: Array<Profile | null> | CatalogueUnavailable = [sampleGraphqlProfile];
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

  failAllReadsUnavailable(cause: unknown = new Error('private storage failure')) {
    const unavailable = new CatalogueUnavailable({ cause });
    this.wallpaperOutcome = unavailable;
    this.profileOutcome = unavailable;
    this.batchOutcome = unavailable;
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

export interface GraphqlResponse {
  readonly status: number;
  readonly rawBody: string;
  // biome-ignore lint/suspicious/noExplicitAny: GraphQL JSON payloads are shaped dynamically per query
  readonly body: any;
}

const activeApps: FastifyInstance[] = [];

export async function closeGraphqlApps(): Promise<void> {
  await Promise.all(activeApps.splice(0).map((app) => app.close()));
}

export class GraphqlProtocol {
  constructor(
    readonly app: FastifyInstance,
    readonly inbound: ControlledCatalogueInbound | undefined,
    readonly catalogueDriver: InProcessCatalogueProtocol | undefined,
    readonly graphql?: ReturnType<typeof createGraphql>
  ) {}

  async execute(
    query: string,
    options: { variables?: Record<string, unknown>; headers?: Record<string, string> } = {}
  ): Promise<GraphqlResponse> {
    const response = await this.app.inject({
      method: 'POST',
      url: '/graphql',
      headers: options.headers,
      payload: options.variables ? { query, variables: options.variables } : { query },
    });
    return {
      status: response.statusCode,
      rawBody: response.body,
      body: response.json(),
    };
  }

  expectNoErrors(response: GraphqlResponse) {
    expect(response.body.errors).toBeUndefined();
    return response.body.data;
  }

  expectErrorCode(response: GraphqlResponse, code: string) {
    expect(response.body.errors?.[0]?.extensions?.code).toBe(code);
    return response.body.errors[0];
  }
}

export const graphqlDsl = {
  async withControlledCatalogue(asset: Partial<AssetUrls> = {}) {
    const inbound = new ControlledCatalogueInbound();
    const app = Fastify();
    activeApps.push(app);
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
    return new GraphqlProtocol(app, inbound, undefined, graphql);
  },

  async withRealCatalogue(config: HttpConfig = httpConfig) {
    const catalogueDriver = await createInProcessCatalogueProtocol();
    const app = await createTestHttpApp(config, { catalogue: catalogueDriver.catalogue });
    activeApps.push(app);
    return new GraphqlProtocol(app, undefined, catalogueDriver);
  },

  closeAll: closeGraphqlApps,
};
