import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterEach, describe, expect, it } from 'vitest';
import { CatalogueUnavailable } from '../src/capabilities/catalogue/index.js';
import type { GraphqlGatewayDsl } from './dsl/graphql-dsl.js';
import { gatewayDsl } from './dsl/index.js';
import { sampleGraphqlWallpaper } from './dsl/protocols/graphql-protocol.js';
import { drivingAdapterUnitTests } from './tags.js';

const { graphql } = gatewayDsl;
type GatewayRead = (g: GraphqlGatewayDsl) => ReturnType<GraphqlGatewayDsl['query']>;

afterEach(graphql.closeAll);

describe('GraphQL driving adapter contract', drivingAdapterUnitTests, () => {
  it('maps deprecated userId to the local Profile identifier and translates nullable inputs', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.browseWallpapers({
      filter: { userId: 'legacy', rendition: null },
      sort: null,
      first: null,
      last: 3,
      before: 'before',
      after: null,
      fields: 'legacyUserId',
    });

    expect(response.body.data.searchWallpapers.edges).toEqual([
      { node: { userId: 'profile_a', profileId: 'profile_a' } },
    ]);
    expect(gateway.inbound.calls[0]).toMatchObject({
      input: { profileId: 'legacy', last: 3, before: 'before', rendition: undefined },
    });
  });

  it('returns every public wallpaper field and builds the fallback asset URL', async () => {
    const gateway = await graphql.controlled();

    const response = await gateway.getWallpaper('wlpr_a', { fields: 'summary' });

    expect(response.body.data.getWallpaper).toEqual({
      wallpaperId: sampleGraphqlWallpaper.wallpaperId,
      profileId: sampleGraphqlWallpaper.profileId,
      userId: 'profile_a',
      uploadedAt: sampleGraphqlWallpaper.uploadedAt,
      updatedAt: sampleGraphqlWallpaper.updatedAt,
      asset: { id: 'asset_a', url: 'http://asset:3000/assets/asset_a' },
    });
    expect(gateway.inbound.calls).toEqual([{ operation: 'wallpaper', input: 'wlpr_a' }]);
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
    const gateway = await graphql.controlled();

    const response = await gateway.getWallpaper('wlpr_a', { fields: 'assetUrl', headers });

    expect(response.body.data.getWallpaper.asset.url).toBe(`${base}/assets/asset_a`);
  });

  it('prioritizes configured public asset URL and normalizes its trailing slash', async () => {
    const gateway = await graphql.controlled({
      assetPublicBaseUrl: 'https://cdn.example/assets///',
    });

    const response = await gateway.getWallpaper('wlpr_a', {
      fields: 'assetUrl',
      headers: { origin: 'https://ignored.example' },
    });

    expect(response.body.data.getWallpaper.asset.url).toBe(
      'https://cdn.example/assets/assets/asset_a'
    );
  });

  it('normalizes a relative public asset path', async () => {
    const gateway = await graphql.controlled({ assetPublicPath: 'images/' });

    const response = await gateway.getWallpaper('wlpr_a', {
      fields: 'assetUrl',
      headers: { origin: 'https://public.example' },
    });

    expect(response.body.data.getWallpaper.asset.url).toBe(
      'https://public.example/images/assets/asset_a'
    );
  });

  it('supports resolver execution without a request context and array header values', async () => {
    const gateway = await graphql.controlled();
    const parent = { id: 'asset_a' };

    expect(gateway.resolvers.WallpaperAsset.url(parent, {}, {})).toBe(
      'http://asset:3000/assets/asset_a'
    );
    expect(
      gateway.resolvers.WallpaperAsset.url(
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
    ).toBe('https://first.example/asset/assets/asset_a');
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
      const gateway = await graphql.controlled();
      gateway.givenSearchOutcome(outcome);

      const response = await gateway.browseWallpapers();

      expect(response.status).toBe(200);
      expect(response.body.data).toBeNull();
      expect(response.body.errors).toEqual([
        expect.objectContaining({ message, extensions: { code } }),
      ]);
    }
  );

  it.each<[string, GatewayRead]>([
    ['getWallpaper', (g) => g.getWallpaper('wlpr_a')],
    ['profile', (g) => g.getProfile('profile_a')],
    ['profileByHandle', (g) => g.getProfileByHandle('artist')],
    ['searchWallpapers profile', (g) => g.browseWallpapers({ fields: 'withProfile' })],
  ])('translates read unavailability for %s', async (_name, read) => {
    const gateway = await graphql.controlled();
    gateway.givenAllReadsUnavailable();

    const response = await read(gateway);

    gateway.expectError(response, 'SERVICE_UNAVAILABLE', {
      message: 'The catalogue is temporarily unavailable',
    });
  });

  it('hides unexpected Effect defects', async () => {
    const gateway = await graphql.controlled();
    gateway.givenUnexpectedDefect();

    const response = await gateway.getWallpaper('wlpr_a');

    gateway.expectError(response, 'INTERNAL_SERVER_ERROR', {
      message: 'An unexpected error occurred',
    });
    expect(JSON.stringify(response)).not.toContain('vendor secret');
  });

  it.each<[string, GatewayRead]>([
    ['empty wallpaperId', (g) => g.getWallpaper('')],
    ['invalid wallpaperId', (g) => g.getWallpaper('invalid')],
    ['empty profile id', (g) => g.getProfile('')],
    ['empty handle', (g) => g.getProfileByHandle('')],
  ])(
    'rejects invalid external identity before invoking the capability: %s',
    async (_name, read) => {
      const gateway = await graphql.controlled();

      const response = await read(gateway);

      gateway.expectErrorCode(response, 'BAD_USER_INPUT');
      gateway.expectNoInboundCalls();
    }
  );

  it.each(['{getWallpaper{wallpaperId}}', '{unknownField}', '{'])(
    'retains GraphQL syntax/validation errors: %s',
    async (queryText) => {
      const gateway = await graphql.controlled();

      const response = await gateway.query(queryText);

      expect(response.status).toBe(400);
      expect(response.body.errors.length).toBeGreaterThan(0);
      gateway.expectNoInboundCalls();
    }
  );

  it('rejects structurally invalid non-color resolver arguments without leaking library details', async () => {
    const gateway = await graphql.controlled();

    await expect(
      gateway.resolvers.Query.searchWallpapers({}, { filter: { rendition: { format: 'secret' } } })
    ).rejects.toMatchObject({
      message: 'Invalid query arguments',
      extensions: { code: 'BAD_USER_INPUT' },
    });
    gateway.expectNoInboundCalls();
  });

  it('preserves the query throughput, duration and result count dashboard metrics', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
    const provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
    try {
      const gateway = await graphql.controlled();
      await gateway.browseWallpapers();
      await gateway.getWallpaper('wlpr_a');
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
      const gateway = await graphql.controlled();
      const response = await gateway.browseWallpapers();
      const data = gateway.expectNoErrors(response);
      expect(data.searchWallpapers.edges).toHaveLength(1);
    } finally {
      metrics.disable();
    }
  });
});
