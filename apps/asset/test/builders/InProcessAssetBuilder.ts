import {
  type AddMethodsType,
  BaseTesterBuilder,
  type S3TesterBuilder,
  type NatsTesterBuilder,
  type PostgresTesterBuilder,
} from '@wallpaperdb/test-utils';
import type { FastifyInstance } from 'fastify';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createApp } from '../../src/app.js';
import type { Config } from '../../src/config.js';
import * as schema from '../../src/db/schema.js';
import { openPool } from '../helpers/postgres.js';

export interface InProcessAssetOptions {
  configOverrides?: Partial<Config>;
  logger?: boolean;
}
export class InProcessAssetTesterBuilder extends BaseTesterBuilder<
  'InProcessAsset',
  [PostgresTesterBuilder, S3TesterBuilder, NatsTesterBuilder]
> {
  readonly name = 'InProcessAsset' as const;
  constructor(private readonly options: InProcessAssetOptions = {}) {
    super();
  }
  addMethods<
    TBase extends AddMethodsType<[PostgresTesterBuilder, S3TesterBuilder, NatsTesterBuilder]>,
  >(Base: TBase) {
    const options = this.options;
    return class extends Base {
      app: FastifyInstance | null = null;
      fixtureDatabase: ReturnType<typeof openPool> | null = null;
      _appInitialized = false;
      withInProcessApp() {
        if (this._appInitialized) return this;
        this._appInitialized = true;
        this.withStream('PROFILE');
        this.addSetupHook(async () => {
          const postgres = this.getPostgres();
          const s3 = this.getS3();
          const nats = this.getNats();
          const config: Config = {
            nodeEnv: 'test',
            port: 0,
            databaseUrl: postgres.connectionStrings.fromHost,
            s3Endpoint: s3.endpoints.fromHost,
            s3AccessKeyId: s3.options.accessKey,
            s3SecretAccessKey: s3.options.secretKey,
            s3Bucket: s3.buckets[0] ?? 'wallpapers',
            s3Region: 'us-east-1',
            profilePictureBucket: 'profile-pictures',
            natsUrl: nats.endpoints.fromHost,
            natsStream: nats.streams[0] ?? 'WALLPAPER',
            assetStream: 'ASSET',
            otelServiceName: 'asset-test',
            maxResizeWidth: 7680,
            maxResizeHeight: 4320,
            userServiceUrl: process.env.USER_SERVICE_URL,
            userAssetServiceToken: process.env.USER_MEDIA_SERVICE_TOKEN,
            ...options.configOverrides,
          };
          this.fixtureDatabase = openPool(config.databaseUrl);
          this.app = await createApp(config, { logger: options.logger ?? false });
        });
        this.addDestroyHook(async () => {
          try {
            await this.app?.close();
          } finally {
            await this.fixtureDatabase?.close();
            this.app = null;
            this.fixtureDatabase = null;
          }
        });
        return this;
      }
      getFixtureDatabase() {
        if (!this.fixtureDatabase) throw new Error('Fixture database is not initialized');
        return drizzle(this.fixtureDatabase.pool, { schema });
      }
      getApp(): FastifyInstance {
        if (!this.app) throw new Error('App is not initialized');
        return this.app;
      }
    };
  }
}
