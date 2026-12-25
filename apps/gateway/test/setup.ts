import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  NatsTesterBuilder,
} from '@wallpaperdb/test-utils';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';
import { createSearchFixture } from './search-fixture.js';

/** Private broker, application and indices; only the physical search server is shared. */
export function createGatewayTester(
  options: { app?: boolean; configOverrides?: Partial<Config> } = {}
) {
  const Tester = createDefaultTesterBuilder()
    .with(DockerTesterBuilder)
    .with(NatsTesterBuilder)
    .build();
  const broker = new Tester()
    .withNats((nats) => nats.withJetstream())
    .withStream('WALLPAPER')
    .withStream('ASSET')
    .withStream('PROFILE');
  const search = createSearchFixture();
  let app: FastifyInstance | undefined;
  let config: Config | undefined;
  let environment: Record<string, string> | undefined;
  return {
    search,
    nats: broker.nats,
    async setup() {
      await Promise.all([broker.setup(), search.connect()]);
      environment = {
        NODE_ENV: 'test',
        ...search.environment,
        NATS_URL: broker.nats.config.endpoints.fromHost,
        REDIS_ENABLED: 'false',
        ASSET_SERVICE_URL: 'http://asset.example.test',
        USER_SERVICE_URL: 'http://user.example.test',
        WALLPAPER_SERVICE_URL: 'http://wallpaper.example.test',
        COLOR_EXTRACTOR_SERVICE_URL: 'http://color-extractor.example.test',
        ASSET_PRIVATE_URL: 'http://asset-private.example.test',
        CURSOR_SECRET: 'gateway-test-secret-at-least-thirty-two-characters',
      };
      config = { ...loadConfig(environment), ...options.configOverrides };
      if (options.app !== false) {
        app = await createApp(config, { logger: false, enableOtel: false, backfills: [] });
      }
    },
    getApp() {
      if (!app) throw new Error('Call setup() with the application enabled before getApp().');
      return app;
    },
    getEnvironment() {
      if (!environment) throw new Error('Call setup() before getEnvironment().');
      return environment;
    },
    getGatewayConfig() {
      if (!config) throw new Error('Call setup() before getGatewayConfig().');
      return config;
    },
    async destroy() {
      try {
        await app?.close();
      } finally {
        try {
          await broker.destroy();
        } finally {
          await search.destroy();
        }
      }
    },
  };
}
