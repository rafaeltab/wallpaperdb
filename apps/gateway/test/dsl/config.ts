import { ConfigProvider, Effect } from 'effect';
import { gatewayConfig, loadConfig } from '../../src/config.js';
import { gatewayEnvironment } from '../helpers/environment.js';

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
