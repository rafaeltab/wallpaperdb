import { describe, expect, it } from 'vitest';
import { ConfigProvider, Effect } from 'effect';
import { gatewayConfig, loadConfig } from '../src/config.js';
import { gatewayEnvironment } from './helpers/environment.js';
import { functionalDetailTests } from './helpers/tags.js';
const environment = { ...gatewayEnvironment, REDIS_ENABLED: 'false' };
describe('startup configuration', functionalDetailTests, () => {
  it('allows direct development access and parses explicit proxy addresses', () => {
    expect(loadConfig(environment).trustedProxies).toEqual([]);
    expect(
      loadConfig({
        ...environment,
        TRUSTED_PROXIES: ' 10.0.0.1, 192.0.2.0/24, ::1, 2001:db8::/32 ',
      }).trustedProxies
    ).toEqual(['10.0.0.1', '192.0.2.0/24', '::1', '2001:db8::/32']);
  });
  it.each([
    undefined,
    '',
    '   ',
    'true',
    '*',
    'loopback',
    '0.0.0.0/0',
    '::/0',
    '10.0.0.1/33',
    '::1/129',
    'proxy.example',
    '10.0.0.1,',
  ])('rejects unsafe or missing production proxy configuration: %s', async (proxies) => {
    const error = await Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown(
            { ...environment, NODE_ENV: 'production', TRUSTED_PROXIES: proxies },
            { preserveEmptyStrings: true }
          )
        ),
        Effect.flip
      )
    );
    expect(error.fields).toContain('TRUSTED_PROXIES');
  });
  it('identifies invalid configuration fields without retaining supplied secrets', async () => {
    const secret = 'private';
    const error = await Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...environment, CURSOR_SECRET: secret })
        ),
        Effect.flip
      )
    );
    expect(error.fields).toContain('CURSOR_SECRET');
    expect(JSON.stringify(error)).not.toContain(secret);
  });
  it('reports provider failures without retaining connection details', async () => {
    const provider = ConfigProvider.make(() =>
      Effect.fail(new ConfigProvider.SourceError({ message: 'private connection details' }))
    );
    const error = await Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.flip
      )
    );
    expect(error).toMatchObject({ _tag: 'GatewayConfigurationError', fields: [] });
    expect(JSON.stringify(error)).not.toContain('private connection details');
  });
  it('parses defaults once without reading ambient configuration', () => {
    expect(loadConfig(environment)).toMatchObject({
      assetServiceUrl: 'http://127.0.0.1:3003',
      userServiceUrl: 'http://127.0.0.1:3009',
      wallpaperServiceUrl: 'http://127.0.0.1:3010',
      colorExtractorServiceUrl: 'http://127.0.0.1:3007',
      assetPrivateUrl: 'http://127.0.0.1:3013',
      assetPublicPath: '/asset',
      port: 3004,
      opensearchIndex: 'wallpapers',
      opensearchProfileIndex: 'profiles',
      opensearchAssetColorsIndex: 'asset-colors',
      opensearchAssetCapabilitiesIndex: 'asset-capabilities',
      projectionVersion: 1,
      redisEnabled: false,
      graphqlIntrospectionEnabled: true,
      graphqlMaxComplexity: 2000,
      graphqlMaxActive: 32,
      graphqlDeadlineMs: 5000,
      quotaCapacity: 1000000,
      quotaRefillMs: 60000,
      quotaFallbackCapacity: 100000,
      quotaFallbackRefillMs: 60000,
      quotaFallbackMaxVisitors: 10000,
      cursorExpirationMs: 604800000,
    });
  });
  it('gives a later projection version its own indices', () => {
    expect(loadConfig({ ...environment, PROJECTION_VERSION: '2' })).toMatchObject({
      opensearchIndex: 'wallpapers_v2',
      opensearchProfileIndex: 'profiles_v2',
      opensearchAssetColorsIndex: 'asset-colors_v2',
      opensearchAssetCapabilitiesIndex: 'asset-capabilities_v2',
    });
  });
  it('treats an empty internal credential as not configured', () => {
    const config = loadConfig({
      ...environment,
      GATEWAY_OPERATOR_TOKEN: '',
      GATEWAY_BACKFILL_SERVICE_TOKEN: '',
    });
    expect(config.operatorToken).toBeUndefined();
    expect(config.backfillServiceToken).toBeUndefined();
  });
  it('redacts successfully loaded credentials when configuration is inspected', () => {
    const config = loadConfig({
      ...environment,
      OPENSEARCH_PASSWORD: 'search-private',
      REDIS_PASSWORD: 'quota-private',
      GATEWAY_OPERATOR_TOKEN: 'operator-private'.repeat(2),
      GATEWAY_BACKFILL_SERVICE_TOKEN: 'backfill-private'.repeat(2),
    });
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain('search-private');
    expect(serialized).not.toContain('quota-private');
    expect(serialized).not.toContain('operator-private');
    expect(serialized).not.toContain('backfill-private');
    expect(serialized).not.toContain(environment.CURSOR_SECRET);
  });
  it('parses explicit values and production introspection defaults', () => {
    expect(
      loadConfig({
        ...environment,
        NODE_ENV: 'production',
        TRUSTED_PROXIES: '10.0.0.1',
        PORT: '7000',
        OPENSEARCH_INDEX: 'custom_wallpapers',
        OPENSEARCH_PROFILE_INDEX: 'custom_profiles',
        OPENSEARCH_ASSET_COLORS_INDEX: 'custom_colors',
        OPENSEARCH_ASSET_CAPABILITIES_INDEX: 'custom_capabilities',
        PROJECTION_VERSION: '2',
        RATE_LIMIT_ENABLED: 'true',
        GRAPHQL_INTROSPECTION_ENABLED: 'true',
        GRAPHQL_MAX_COMPLEXITY: '1505',
        REDIS_ENABLED: 'true',
        REDIS_HOST: '127.0.0.1',
        REDIS_PORT: '6379',
        ASSET_PUBLIC_BASE_URL: 'https://cdn.example.com',
      })
    ).toMatchObject({
      port: 7000,
      opensearchIndex: 'custom_wallpapers',
      opensearchProfileIndex: 'custom_profiles',
      opensearchAssetColorsIndex: 'custom_colors',
      opensearchAssetCapabilitiesIndex: 'custom_capabilities',
      projectionVersion: 2,
      rateLimitEnabled: true,
      graphqlIntrospectionEnabled: true,
      graphqlMaxComplexity: 1505,
      redisEnabled: true,
    });
    expect(
      loadConfig({
        ...environment,
        NODE_ENV: 'production',
        TRUSTED_PROXIES: '10.0.0.1',
        REDIS_ENABLED: 'true',
      }).graphqlIntrospectionEnabled
    ).toBe(false);
  });
  it.each([
    { QUOTA_CAPACITY: '99', GRAPHQL_MAX_COMPLEXITY: '10' },
    { QUOTA_CAPACITY: '100', GRAPHQL_MAX_COMPLEXITY: '101' },
    { QUOTA_REFILL_MS: '0' },
    { QUOTA_FALLBACK_CAPACITY: '99', GRAPHQL_MAX_COMPLEXITY: '10' },
    { QUOTA_FALLBACK_CAPACITY: '100', GRAPHQL_MAX_COMPLEXITY: '101' },
    { QUOTA_FALLBACK_REFILL_MS: '0' },
    { QUOTA_FALLBACK_MAX_VISITORS: '0' },
    { GRAPHQL_MAX_ACTIVE: '0' },
    { GRAPHQL_DEADLINE_MS: '0' },
    { GRAPHQL_MAX_ACTIVE: '1.5' },
    { PORT: '10garbage' },
    { OPENSEARCH_INDEX: '' },
    { OPENSEARCH_PROFILE_INDEX: '' },
    { OPENSEARCH_ASSET_COLORS_INDEX: '' },
    { OPENSEARCH_ASSET_CAPABILITIES_INDEX: '' },
    { PROJECTION_VERSION: '0' },
    { PROJECTION_VERSION: 'v2' },
    { CURSOR_SECRET: 'short' },
    { USER_SERVICE_URL: undefined },
    { USER_SERVICE_URL: 'user' },
    { WALLPAPER_SERVICE_URL: undefined },
    { WALLPAPER_SERVICE_URL: 'wallpaper' },
    { COLOR_EXTRACTOR_SERVICE_URL: undefined },
    { COLOR_EXTRACTOR_SERVICE_URL: 'color-extractor' },
    { ASSET_PRIVATE_URL: undefined },
    { ASSET_PRIVATE_URL: 'asset' },
    { GATEWAY_OPERATOR_TOKEN: 'short' },
    { GATEWAY_BACKFILL_SERVICE_TOKEN: 'short' },
    { RATE_LIMIT_ENABLED: 'yes' },
    { GRAPHQL_MAX_DEPTH: '0' },
    { ASSET_PUBLIC_BASE_URL: 'invalid' },
    { PORT: '65536' },
  ])('fails invalid startup configuration without exposing supplied values %j', (invalid) => {
    expect(() => loadConfig({ ...environment, ...invalid })).toThrow(
      'Invalid gateway configuration'
    );
  });
});

it.each(['RATE_LIMIT_ENABLED', 'REDIS_ENABLED'])(
  'rejects disabled production protection %s but permits explicit development disabling',
  functionalDetailTests,
  async (field) => {
    const overrides = {
      ...environment,
      NODE_ENV: 'production',
      TRUSTED_PROXIES: '10.0.0.1',
      REDIS_ENABLED: 'true',
      [field]: 'false',
    };
    const error = await Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(overrides)),
        Effect.flip
      )
    );
    expect(error.fields).toContain(field);
    expect(() => loadConfig({ ...overrides, NODE_ENV: 'development' })).not.toThrow();
  }
);
