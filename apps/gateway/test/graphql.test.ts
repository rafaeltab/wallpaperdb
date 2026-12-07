import { Effect, Layer, ManagedRuntime } from 'effect';
import { COLOR_FEATURE_NAMES, CatalogueUnavailable } from '../src/capabilities/catalogue/index.js';
import { HttpExecution, httpExecutionLayer } from '../src/runtime.js';
import { createTestHttpApp, httpTestLayer } from './helpers/http-fixture.js';
import { setup as setupCatalogue } from './helpers/catalogue.js';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import Fastify from 'fastify';
import mercurius from 'mercurius';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  Catalogue,
  Profile,
  ProfileSearchOutcome,
  SearchProfiles,
  SearchOutcome,
  SearchWallpapers,
  Wallpaper,
} from '../src/capabilities/catalogue/index.js';
import { createGraphql, type AssetUrls } from '../src/graphql/index.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const wallpaper: Wallpaper = {
  wallpaperId: 'wlpr_a',
  profileId: 'profile_a',
  variants: [
    {
      width: 1920,
      height: 1080,
      aspectRatio: 16 / 9,
      format: 'image/webp',
      fileSizeBytes: 1234,
      createdAt: timestamp,
    },
  ],
  uploadedAt: timestamp,
  updatedAt: timestamp,
};
const profile: Profile = {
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
const page = {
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
const applications: Array<ReturnType<typeof Fastify>> = [];
afterEach(async () => {
  await Promise.all(applications.splice(0).map((app) => app.close()));
});
async function setup(asset: Partial<AssetUrls> = {}) {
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
describe('GraphQL driving adapter contract', drivingAdapterUnitTests, () => {
  it('exposes exactly the shared named vocabulary and admits every enum through Catalogue', async () => {
    const { read, catalogue } = await setupCatalogue();
    const app = await createTestHttpApp(undefined, { catalogue });
    applications.push(app);
    const schemaResponse = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: { query: '{ __type(name:"ColorTargetName") { enumValues { name } } }' },
    });
    expect(schemaResponse.statusCode).toBe(200);
    expect(schemaResponse.json()).toEqual({
      data: {
        __type: { enumValues: COLOR_FEATURE_NAMES.map((name) => ({ name: name.toUpperCase() })) },
      },
    });
    for (const name of COLOR_FEATURE_NAMES) {
      const response = await app.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query: `{ searchWallpapers(sort:{color:{targets:[{name:${name.toUpperCase()}}]}}) { edges { node { wallpaperId } } } }`,
        },
      });
      expect(response.statusCode, name).toBe(200);
      expect(response.json(), name).toEqual({ data: { searchWallpapers: { edges: [] } } });
      expect(read.selections.at(-1)?.color?.targetCount, name).toBe(1);
    }
    expect(read.selections).toHaveLength(COLOR_FEATURE_NAMES.length);
  });
  it('translates filters, legacy identity, pagination and color targets into the inbound query', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      `{ searchWallpapers(filter:{profileId:"profile_a",userId:"ignored",variants:{width:1920,height:1080,aspectRatio:1.77,format:"image/webp"}},sort:{color:{mode:PROPORTIONS,quality:STRICT,targets:[{color:"#FF0000",percent:20},{name:NEAR_NEUTRAL,percent:0}]}},first:2,after:"cursor") {edges{node{wallpaperId}}pageInfo{hasNextPage hasPreviousPage startCursor endCursor}} }`
    );
    expect(response.status).toBe(200);
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls).toEqual([
      {
        operation: 'search',
        input: {
          profileId: 'profile_a',
          variants: { width: 1920, height: 1080, aspectRatio: 1.77, format: 'image/webp' },
          color: {
            mode: 'proportions',
            quality: 'strict',
            targets: [
              { color: '#FF0000', percent: 20 },
              { name: 'near_neutral', percent: 0 },
            ],
          },
          first: 2,
          after: 'cursor',
        },
      },
    ]);
    expect(response.body.data.searchWallpapers).toEqual({
      edges: [{ node: { wallpaperId: 'wlpr_a' } }],
      pageInfo: page.pageInfo,
    });
  });
  it.each(['', 'mode:null,quality:null,'])(
    'leaves omitted and null color options for the capability defaults: %s',
    async (options) => {
      const { query, inbound } = await setup();
      const response = await query(
        `{searchWallpapers(sort:{color:{${options}targets:[{color:"#FF0000",name:null},{name:BLUE,color:null,percent:null}]}}){edges{node{wallpaperId}}}}`
      );
      expect(response.body.errors).toBeUndefined();
      expect(inbound.calls[0]).toMatchObject({
        input: {
          color: {
            mode: undefined,
            quality: undefined,
            targets: [
              { color: '#FF0000', name: undefined, percent: undefined },
              { name: 'blue', color: undefined, percent: undefined },
            ],
          },
        },
      });
    }
  );
  it.each([
    ['VIBE', 'RELAXED', 'vibe', 'relaxed'],
    ['VIBE', 'FAVORITE', 'vibe', 'favorite'],
    ['PROPORTIONS', 'STRICT', 'proportions', 'strict'],
  ])(
    'translates mode %s and quality %s without changing targets',
    async (mode, quality, localMode, localQuality) => {
      const { query, inbound } = await setup();
      const percent = mode === 'PROPORTIONS' ? ',percent:100' : '';
      const response = await query(
        `{searchWallpapers(sort:{color:{mode:${mode},quality:${quality},targets:[{name:RED${percent}}]}}){edges{node{wallpaperId}}}}`
      );
      expect(response.body.errors).toBeUndefined();
      expect(inbound.calls[0]).toMatchObject({
        input: {
          color: {
            mode: localMode,
            quality: localQuality,
            targets: [{ name: 'red', percent: mode === 'PROPORTIONS' ? 100 : undefined }],
          },
        },
      });
    }
  );
  it.each(COLOR_FEATURE_NAMES)('translates the named target %s', async (name) => {
    const { query, inbound } = await setup();
    const response = await query(
      `{searchWallpapers(sort:{color:{targets:[{name:${name.toUpperCase()}}]}}){edges{node{wallpaperId}}}}`
    );
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls[0]).toMatchObject({
      input: { color: { targets: [{ name }] } },
    });
  });
  it.each([
    [
      '[{name:RED,percent:0},{name:BLUE,percent:0}]',
      [
        { name: 'red', percent: 0 },
        { name: 'blue', percent: 0 },
      ],
    ],
    [
      '[{name:RED,percent:100},{name:BLUE,percent:100}]',
      [
        { name: 'red', percent: 100 },
        { name: 'blue', percent: 100 },
      ],
    ],
    ['[{name:RED,percent:20}]', [{ name: 'red', percent: 20 }]],
    [
      '[{name:RED,percent:20},{name:RED,percent:20}]',
      [
        { name: 'red', percent: 20 },
        { name: 'red', percent: 20 },
      ],
    ],
  ] as const)(
    'preserves independent proportions, duplicates and partial compositions: %s',
    async (targets, localTargets) => {
      const { query, inbound } = await setup();
      const response = await query(
        `{searchWallpapers(sort:{color:{mode:PROPORTIONS,targets:${targets}}}){edges{node{wallpaperId}}}}`
      );
      expect(response.body.errors).toBeUndefined();
      expect(inbound.calls).toHaveLength(1);
      expect(inbound.calls[0]).toMatchObject({
        input: { color: { mode: 'proportions', targets: localTargets } },
      });
    }
  );
  it('maps deprecated userId to the local Profile identifier and translates nullable inputs', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      `{searchWallpapers(filter:{userId:"legacy",variants:{width:null}},sort:null,first:null,last:3,before:"before",after:null){edges{node{userId profileId}}}}`
    );
    expect(response.body.data.searchWallpapers.edges).toEqual([
      { node: { userId: 'profile_a', profileId: 'profile_a' } },
    ]);
    expect(inbound.calls[0]).toMatchObject({
      input: { profileId: 'legacy', last: 3, before: 'before', variants: { width: undefined } },
    });
  });
  it('returns every public wallpaper and variant field and builds the fallback asset URL', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      `{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId profileId userId uploadedAt updatedAt variants{width height aspectRatio format fileSizeBytes createdAt url}}}`
    );
    expect(response.body.data.getWallpaper).toEqual({
      ...wallpaper,
      userId: 'profile_a',
      variants: [
        {
          ...wallpaper.variants[0],
          url: 'http://asset:3000/wallpapers/wlpr_a?w=1920&h=1080&format=image/webp',
        },
      ],
    });
    expect(inbound.calls).toEqual([{ operation: 'wallpaper', input: 'wlpr_a' }]);
  });
  it.each([
    [{ origin: 'https://public.example' }, 'https://public.example/asset'],
    [
      { 'x-forwarded-proto': 'https, http', 'x-forwarded-host': 'proxy.example, internal' },
      'https://proxy.example/asset',
    ],
    [{ origin: 'invalid' }, 'http://asset:3000'],
    [{ origin: 'ftp://public.example' }, 'http://asset:3000'],
    [{ origin: 'https://public.example/path' }, 'http://asset:3000'],
    [{ 'x-forwarded-proto': 'https' }, 'http://asset:3000'],
    [{ 'x-forwarded-proto': 'ftp', 'x-forwarded-host': 'proxy.example' }, 'http://asset:3000'],
    [{ 'x-forwarded-proto': ',', 'x-forwarded-host': ',' }, 'http://asset:3000'],
  ])('resolves asset URLs from parsed request headers %j', async (headers, base) => {
    const { query } = await setup();
    const response = await query('{getWallpaper(wallpaperId:"wlpr_a"){variants{url}}}', headers);
    expect(response.body.data.getWallpaper.variants[0].url).toBe(
      `${base}/wallpapers/wlpr_a?w=1920&h=1080&format=image/webp`
    );
  });
  it('prioritizes configured public asset URL and normalizes its trailing slash', async () => {
    const { query } = await setup({ assetPublicBaseUrl: 'https://cdn.example/assets///' });
    const response = await query('{getWallpaper(wallpaperId:"wlpr_a"){variants{url}}}', {
      origin: 'https://ignored.example',
    });
    expect(response.body.data.getWallpaper.variants[0].url).toContain(
      'https://cdn.example/assets/wallpapers/'
    );
  });
  it('normalizes a relative public asset path', async () => {
    const { query } = await setup({ assetPublicPath: 'images/' });
    const response = await query('{getWallpaper(wallpaperId:"wlpr_a"){variants{url}}}', {
      origin: 'https://public.example',
    });
    expect(response.body.data.getWallpaper.variants[0].url).toContain(
      'https://public.example/images/wallpapers/'
    );
  });
  it('supports resolver execution without a request context and array header values', async () => {
    const { graphql } = await setup();
    const parent = {
      ...wallpaper.variants[0],
      wallpaperId: 'wlpr_a',
      width: 1920,
      height: 1080,
      aspectRatio: 16 / 9,
      format: 'image/webp',
      fileSizeBytes: 1234,
      createdAt: timestamp,
    };
    expect(graphql.resolvers.Variant.url(parent, {}, {})).toContain(
      'http://asset:3000/wallpapers/'
    );
    expect(
      graphql.resolvers.Variant.url(
        parent,
        {},
        {
          reply: {
            request: {
              headers: {
                'x-forwarded-proto': 'https',
                'x-forwarded-host': ['first.example', 'second.example'],
              },
            },
          },
        }
      )
    ).toContain('https://first.example/asset/wallpapers/');
  });
  it('returns Profiles by ID and Handle, public picture and canonical path', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      '{profile(id:"profile_a"){id handle displayName biographyMarkdown version createdAt updatedAt canonicalPath picture{id url}} profileByHandle(handle:"ARTIST"){profile{id} requestedHandle isAlias canonicalHandle}}'
    );
    expect(response.body.data.profile).toEqual({
      id: 'profile_a',
      handle: 'artist',
      displayName: 'Artist',
      biographyMarkdown: 'A biography',
      version: 1,
      createdAt: timestamp,
      updatedAt: timestamp,
      canonicalPath: '/profiles/@artist',
      picture: { id: 'picture_a', url: 'http://asset:3000/profile-pictures/picture_a' },
    });
    expect(response.body.data.profileByHandle).toEqual({
      profile: { id: 'profile_a' },
      requestedHandle: 'ARTIST',
      isAlias: false,
      canonicalHandle: 'artist',
    });
    expect(inbound.calls).toContainEqual({ operation: 'profile', input: 'profile_a' });
    expect(inbound.calls).toContainEqual({ operation: 'profileByHandle', input: 'ARTIST' });
  });
  it('preserves null missing records and absent Profile pictures', async () => {
    const { query, inbound } = await setup();
    inbound.wallpaperOutcome = null;
    inbound.profileOutcome = null;
    expect(
      (
        await query(
          '{getWallpaper(wallpaperId:"wlpr_missing"){wallpaperId} profile(id:"missing"){id} profileByHandle(handle:"missing"){profile{id}}}'
        )
      ).body.data
    ).toEqual({ getWallpaper: null, profile: null, profileByHandle: null });
    inbound.profileOutcome = { ...profile, pictureAssetId: null };
    expect(
      (await query('{profile(id:"profile_a"){picture{id}}}')).body.data.profile.picture
    ).toBeNull();
  });
  it('translates alias resolution without exposing the private alias list', async () => {
    const { query, inbound } = await setup();
    inbound.profileOutcome = { ...profile, aliases: [{ handle: 'former', claimGeneration: 2 }] };
    const response = await query(
      '{profileByHandle(handle:"FoRmEr"){requestedHandle isAlias canonicalHandle profile{id version handle canonicalPath picture{id url}}}}'
    );
    expect(response.body.errors).toBeUndefined();
    expect(response.body.data.profileByHandle).toEqual({
      requestedHandle: 'FoRmEr',
      isAlias: true,
      canonicalHandle: 'artist',
      profile: {
        id: 'profile_a',
        version: 1,
        handle: 'artist',
        canonicalPath: '/profiles/@artist',
        picture: { id: 'picture_a', url: 'http://asset:3000/profile-pictures/picture_a' },
      },
    });
    const enumeration = await query('{profile(id:"profile_a"){aliases}}');
    expect(enumeration.body.errors[0].message).toContain('Cannot query field "aliases"');
  });
  it('translates Profile discovery into its capability request and public connection', async () => {
    const { query, inbound } = await setup();
    const response = await query(`{
      searchProfiles(query:" @Aurora ",first:2,after:"cursor") {
        edges {node{id version handle displayName canonicalPath picture{id url}}}
        pageInfo {hasNextPage hasPreviousPage startCursor endCursor}
      }
    }`);
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls).toEqual([
      { operation: 'searchProfiles', input: { query: ' @Aurora ', first: 2, after: 'cursor' } },
    ]);
    expect(response.body.data.searchProfiles).toEqual({
      edges: [
        {
          node: {
            id: 'profile_a',
            version: 1,
            handle: 'artist',
            displayName: 'Artist',
            canonicalPath: '/profiles/@artist',
            picture: { id: 'picture_a', url: 'http://asset:3000/profile-pictures/picture_a' },
          },
        },
      ],
      pageInfo: page.pageInfo,
    });
  });
  it('normalizes nullable Profile pagination to the capability defaults', async () => {
    const { query, inbound } = await setup();
    expect(
      (await query('{searchProfiles(query:"a",first:null,after:null){edges{node{id}}}}')).body
        .errors
    ).toBeUndefined();
    expect(inbound.calls).toEqual([
      { operation: 'searchProfiles', input: { query: 'a', first: undefined, after: undefined } },
    ]);
  });
  it.each([
    [new CatalogueUnavailable({ cause: 'private search failure' }), 'SERVICE_UNAVAILABLE'],
    [{ _tag: 'InvalidCursor' }, 'INVALID_CURSOR'],
    [{ _tag: 'InvalidSearch', reason: 'Profile query is invalid' }, 'BAD_USER_INPUT'],
  ] as const)('translates Profile discovery outcome %j', async (outcome, code) => {
    const { query, inbound } = await setup();
    inbound.profileSearchOutcome = outcome;
    const response = await query('{searchProfiles(query:"a"){edges{node{id}}}}');
    expect(response.body.data).toBeNull();
    expect(response.body.errors[0].extensions.code).toBe(code);
    expect(JSON.stringify(response)).not.toContain('private search failure');
  });
  it('scopes nested wallpaper reads to the resolved Profile', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      '{profile(id:"profile_a"){wallpapers(first:2,after:"next"){edges{node{wallpaperId}}}}}'
    );
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls).toContainEqual({
      operation: 'search',
      input: { profileId: 'profile_a', first: 2, after: 'next' },
    });
  });
  it('batches contributor reads and preserves missing slots and duplicates', async () => {
    const { query, inbound } = await setup();
    inbound.searchOutcome = {
      _tag: 'Found',
      value: {
        ...page,
        wallpapers: [
          wallpaper,
          { ...wallpaper, wallpaperId: 'wlpr_b', profileId: 'missing' },
          { ...wallpaper, wallpaperId: 'wlpr_c' },
        ],
      },
    };
    inbound.batchOutcome = [profile, null, profile];
    const response = await query('{searchWallpapers{edges{node{wallpaperId profile{id}}}}}');
    expect(response.body.errors).toBeUndefined();
    expect(
      response.body.data.searchWallpapers.edges.map(
        (edge: { node: { profile: unknown } }) => edge.node.profile
      )
    ).toEqual([{ id: 'profile_a' }, null, { id: 'profile_a' }]);
    expect(inbound.calls.filter((call) => call.operation === 'profiles')).toEqual([
      { operation: 'profiles', input: ['profile_a', 'missing', 'profile_a'] },
    ]);
  });
  it.each([
    [
      new CatalogueUnavailable({ cause: new Error('private storage failure') }),
      'SERVICE_UNAVAILABLE',
      'The catalogue is temporarily unavailable',
    ],
    [{ _tag: 'InvalidCursor' }, 'INVALID_CURSOR', 'Invalid or expired cursor'],
    [
      { _tag: 'InvalidSearch', reason: 'Page size must be a positive integer' },
      'BAD_USER_INPUT',
      'Page size must be a positive integer',
    ],
  ] as const)(
    'translates search outcome %j into GraphQL extensions',
    async (outcome, code, message) => {
      const { query, inbound } = await setup();
      inbound.searchOutcome = outcome;
      const response = await query('{searchWallpapers{edges{node{wallpaperId}}}}');
      expect(response.status).toBe(200);
      expect(response.body.data).toBeNull();
      expect(response.body.errors).toEqual([
        expect.objectContaining({ message, extensions: { code } }),
      ]);
    }
  );
  it.each([
    'getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}',
    'profile(id:"profile_a"){id}',
    'profileByHandle(handle:"artist"){profile{id}}',
    'searchWallpapers{edges{node{profile{id}}}}',
  ])('translates read unavailability for %s', async (field) => {
    const { query, inbound } = await setup();
    inbound.wallpaperOutcome = new CatalogueUnavailable({
      cause: new Error('private storage failure'),
    });
    inbound.profileOutcome = new CatalogueUnavailable({
      cause: new Error('private storage failure'),
    });
    inbound.batchOutcome = new CatalogueUnavailable({
      cause: new Error('private storage failure'),
    });
    const response = await query(`{${field}}`);
    expect(response.body.errors[0]).toMatchObject({
      message: 'The catalogue is temporarily unavailable',
      extensions: { code: 'SERVICE_UNAVAILABLE' },
    });
  });
  it('hides unexpected Effect defects', async () => {
    const { query, inbound } = await setup();
    inbound.defect = true;
    const response = await query('{getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}');
    expect(response.body.errors[0]).toMatchObject({
      message: 'An unexpected error occurred',
      extensions: { code: 'INTERNAL_SERVER_ERROR' },
    });
    expect(JSON.stringify(response)).not.toContain('vendor secret');
  });
  it.each([
    'getWallpaper(wallpaperId:""){wallpaperId}',
    'getWallpaper(wallpaperId:"invalid"){wallpaperId}',
    'profile(id:""){id}',
    'profileByHandle(handle:""){profile{id}}',
  ])('rejects invalid external identity before invoking the capability: %s', async (field) => {
    const { query, inbound } = await setup();
    const response = await query(`{${field}}`);
    expect(response.body.errors[0].extensions.code).toBe('BAD_USER_INPUT');
    expect(inbound.calls).toEqual([]);
  });
  it.each(['{getWallpaper{wallpaperId}}', '{unknownField}', '{'])(
    'retains GraphQL syntax/validation errors: %s',
    async (queryText) => {
      const { query, inbound } = await setup();
      const response = await query(queryText);
      expect(response.status).toBe(400);
      expect(response.body.errors.length).toBeGreaterThan(0);
      expect(inbound.calls).toEqual([]);
    }
  );
  it.each([
    '{colors:[{color:"#FF0000",amount:1}]}',
    '{targets:[{color:"#FF0000",amount:1}]}',
    '{targets:[{color:"#FF0000",spread:0.5}]}',
    '{targets:[{name:UNKNOWN}]}',
    '{targets:[{name:red}]}',
    '{targets:[{name:RED,percent:10.5}]}',
    '{mode:UNKNOWN,targets:[{name:RED}]}',
    '{quality:UNKNOWN,targets:[{name:RED}]}',
    '{targets:null}',
    '{targets:[null]}',
    '{}',
  ])(
    'rejects malformed color protocol inputs before invoking the capability: %s',
    async (color) => {
      const { query, inbound } = await setup();
      const response = await query(
        `{searchWallpapers(sort:{color:${color}}){edges{node{wallpaperId}}}}`
      );
      expect(response.status).toBe(400);
      expect(response.body.errors.length).toBeGreaterThan(0);
      expect(inbound.calls).toEqual([]);
    }
  );
  it.each([
    { targets: [{ color: 123 }] },
    { targets: [{ name: 'red' }] },
    { targets: [{ color: '#FF0000', percent: 'secret' }] },
    { targets: [{ color: '#FF0000', percent: Number.NaN }] },
    { targets: [{ color: '#FF0000', percent: Number.POSITIVE_INFINITY }] },
    { targets: [{ color: '#FF0000', percent: Number.NEGATIVE_INFINITY }] },
    { targets: [{ color: '#FF0000' }], mode: 'vibe' },
    { targets: [{ color: '#FF0000' }], quality: 'favorite' },
    { targets: null },
    { targets: [null] },
  ])(
    'rejects structurally invalid resolver color arguments without leaking library details: %j',
    async (color) => {
      const { graphql, inbound } = await setup();
      await expect(
        graphql.resolvers.Query.searchWallpapers({}, { sort: { color } })
      ).rejects.toMatchObject({
        message: 'Invalid query arguments',
        extensions: { code: 'BAD_USER_INPUT' },
      });
      expect(inbound.calls).toEqual([]);
    }
  );
  it('rejects structurally invalid non-color resolver arguments without leaking library details', async () => {
    const { graphql, inbound } = await setup();
    await expect(
      graphql.resolvers.Query.searchWallpapers({}, { filter: { variants: { width: 'secret' } } })
    ).rejects.toMatchObject({
      message: 'Invalid query arguments',
      extensions: { code: 'BAD_USER_INPUT' },
    });
    expect(inbound.calls).toEqual([]);
  });
  it('preserves the query throughput, duration and result count dashboard metrics', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    try {
      const { query } = await setup();
      await query(
        '{searchWallpapers{edges{node{wallpaperId}}} getWallpaper(wallpaperId:"wlpr_a"){wallpaperId}}'
      );
      await provider.forceFlush();
      const observed = exporter
        .getMetrics()
        .flatMap((resource) => resource.scopeMetrics.flatMap((scope) => scope.metrics));
      expect(observed.map((metric) => metric.descriptor.name).sort()).toEqual([
        'graphql.query.duration_ms',
        'graphql.query.result_count',
        'graphql.query.total',
      ]);
      const counter = observed.find((metric) => metric.descriptor.name === 'graphql.query.total');
      expect(
        counter?.dataPoints.map((point) => ({ attributes: point.attributes, value: point.value }))
      ).toEqual(
        expect.arrayContaining([
          { attributes: { operation: 'searchWallpapers' }, value: 1 },
          { attributes: { operation: 'getWallpaper', found: 'true' }, value: 1 },
        ])
      );
    } finally {
      metrics.disable();
      await provider.shutdown();
    }
  });
  it('preserves query success when metric recording fails', async () => {
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('metric exporter failed');
      },
    });
    try {
      const { query } = await setup();
      const response = await query('{searchWallpapers{edges{node{wallpaperId}}}}');
      expect(response.body.errors).toBeUndefined();
      expect(response.body.data.searchWallpapers.edges).toHaveLength(1);
    } finally {
      metrics.disable();
    }
  });
});

describe('GraphQL per-target color preferences', drivingAdapterUnitTests, () => {
  it('translates target overrides while preserving query defaults', async () => {
    const { query, inbound } = await setup();
    const response = await query(
      `{searchWallpapers(sort:{color:{quality:STRICT,targets:[{color:"#FF0000",mode:VIBE,quality:RELAXED},{name:DARK,mode:PROPORTIONS,percent:0,quality:FAVORITE},{name:RAINBOW,mode:PROPORTIONS,percent:40}]}}){edges{node{wallpaperId}}}}`
    );
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls[0]).toMatchObject({
      input: {
        color: {
          quality: 'strict',
          targets: [
            { color: '#FF0000', mode: 'vibe', quality: 'relaxed' },
            { name: 'dark', mode: 'proportions', percent: 0, quality: 'favorite' },
            { name: 'rainbow', mode: 'proportions', percent: 40 },
          ],
        },
      },
    });
  });
});
