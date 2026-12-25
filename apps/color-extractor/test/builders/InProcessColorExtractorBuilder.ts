import {
  type AddMethodsType,
  BaseTesterBuilder,
  type NatsTesterBuilder,
  type PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import type { FastifyInstance } from 'fastify';
import { createApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import { createTestLogger } from '@wallpaperdb/test-logger';
import { migrateMeasurements } from '../fixtures/database.js';

const backfillToken = 'gateway-backfill-token-of-more-than-32-characters';
const logger = createTestLogger('InProcessColorExtractorBuilder');

export interface InProcessColorExtractorOptions {
  configOverrides?: Partial<Config>;
  logger?: boolean;
}

export class InProcessColorExtractorTesterBuilder extends BaseTesterBuilder<
  'InProcessColorExtractor',
  [PostgresTesterBuilder, NatsTesterBuilder]
> {
  readonly name = 'InProcessColorExtractor' as const;
  private options: InProcessColorExtractorOptions;

  constructor(options: InProcessColorExtractorOptions = {}) {
    super();
    this.options = options;
  }

  addMethods<TBase extends AddMethodsType<[PostgresTesterBuilder, NatsTesterBuilder]>>(
    Base: TBase
  ) {
    const options = this.options;

    return class extends Base {
      app: FastifyInstance | null = null;
      _appInitialized = false;

      withInProcessApp() {
        if (this._appInitialized) {
          return this;
        }

        this._appInitialized = true;

        this.addSetupHook(async () => {
          logger.debug('[InProcessColorExtractor] Creating app via setup hook');

          const postgres = this.postgres.config;
          const nats = this.getNats();
          if (!postgres || !nats) throw new Error('Postgres and NATS are required');
          await migrateMeasurements(postgres.connectionStrings.fromHost);
          const config: Config = {
            nodeEnv: 'test',
            port: 3007,
            natsUrl: nats.endpoints.fromHost,
            natsStream: nats.streams[0] ?? 'WALLPAPER',
            assetStream: 'ASSET',
            gatewayBackfillServiceToken: backfillToken,
            otelServiceName: 'color-extractor-test',
            analysis: {
              assetServiceUrl: 'http://127.0.0.1:3003',
              serviceToken: 'test-analysis-token',
              databaseUrl: postgres.connectionStrings.fromHost,
              operatorNotification: {
                url: 'http://127.0.0.1:3012/events',
                token: 'test-inbox-token',
              },
            },
            ...options.configOverrides,
          };

          this.app = await createApp(config, {
            logger: options.logger ?? false,
            otelHealthy: true,
          });

          logger.debug('In-process Color Extractor Fastify app ready');
        });

        this.addDestroyHook(async () => {
          if (this.app) {
            logger.debug('Closing in-process Color Extractor Fastify app...');
            await this.app.close();
            this.app = null;
          }
        });

        return this;
      }

      getApp(): FastifyInstance {
        if (!this.app) {
          throw new Error(
            'App not initialized. Did you call withInProcessApp() and setup() first?'
          );
        }
        return this.app;
      }
    };
  }
}
