import { ConfigProvider, Effect } from 'effect';
import { gatewayConfig, loadConfig } from '../../src/config.js';

/** Every setting without a default, with addresses that answer nothing. */
export const gatewayEnvironment = {
  OPENSEARCH_URL: 'http://127.0.0.1:9200',
  NATS_URL: 'nats://127.0.0.1:4222',
  ASSET_SERVICE_URL: 'http://127.0.0.1:3003',
  USER_SERVICE_URL: 'http://127.0.0.1:3009',
  WALLPAPER_SERVICE_URL: 'http://127.0.0.1:3010',
  COLOR_EXTRACTOR_SERVICE_URL: 'http://127.0.0.1:3007',
  ASSET_PRIVATE_URL: 'http://127.0.0.1:3013',
  CURSOR_SECRET: 'test-secret-000000000000000000000000',
};

const baseEnvironment = { ...gatewayEnvironment, REDIS_ENABLED: 'false' };

export const configDsl = {
  baseEnvironment,

  load(overrides: Record<string, string | undefined> = {}) {
    return loadConfig({ ...baseEnvironment, ...overrides });
  },

  loadFailure(
    overrides: Record<string, string | undefined>,
    options: { preserveEmptyStrings?: boolean } = {}
  ) {
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({ ...baseEnvironment, ...overrides }, options)
        ),
        Effect.flip
      )
    );
  },

  loadFromFailingProvider(message: string) {
    const provider = ConfigProvider.make(() =>
      Effect.fail(new ConfigProvider.SourceError({ message }))
    );
    return Effect.runPromise(
      gatewayConfig.pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, provider),
        Effect.flip
      )
    );
  },
};
