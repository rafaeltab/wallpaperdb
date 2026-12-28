import { PostgreSqlContainer } from '@testcontainers/postgresql';
import {
  createDefaultTesterBuilder,
  DockerTesterBuilder,
  S3TesterBuilder,
} from '@wallpaperdb/test-utils';
import { openPool } from '@wallpaperdb/test-utils/postgres';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { connect } from 'nats';
import { GenericContainer, Wait } from 'testcontainers';
import { z } from 'zod';
import type { Config } from '../../src/config.js';
import { assetFixture } from './asset-fixture.js';

const descriptorSchema = z.object({
  brokerConfiguration: z.string(),
  delivery: z.object({
    maxAttempts: z.number(),
    retryDelayMs: z.number(),
    pollMs: z.number(),
    shutdownTimeoutMs: z.number(),
  }),
  application: z.object({ user: z.string(), password: z.string() }),
  operator: z.object({ user: z.string(), password: z.string() }),
  contributorErasure: z.object({ user: z.object({ user: z.string(), password: z.string() }) }),
  erasureLedger: z.object({ user: z.object({ user: z.string(), password: z.string() }) }),
  firstSourceToken: z.string(),
});

/** Starts everything User attaches pictures through: an Asset process that already handles
 * commands, its broker, both databases and object storage. */
export async function startAttachmentStack(options: {
  readonly bucket: string;
  readonly operatorNotification: { readonly url: string; readonly token: string };
}) {
  const cleanups: (() => Promise<unknown>)[] = [];
  let fixture: ReturnType<typeof assetFixture> | undefined;
  const owned = async <A>(starting: Promise<A>, stop: (resource: A) => Promise<unknown>) => {
    const resource = await starting;
    cleanups.unshift(() => stop(resource));
    return resource;
  };
  const close = async () => {
    const errors: unknown[] = [];
    // Asset stops first: it finishes its work through the broker and its database.
    for (const cleanup of [async () => fixture?.close(), ...cleanups.splice(0)])
      await cleanup().catch((error) => errors.push(error));
    if (errors.length) throw new AggregateError(errors, 'Attachment stack cleanup failed');
  };
  const start = async () => {
    const Tester = createDefaultTesterBuilder()
      .with(DockerTesterBuilder)
      .with(S3TesterBuilder)
      .build();
    const tester = new Tester().withS3().withS3Bucket(options.bucket);
    const database = () =>
      owned(new PostgreSqlContainer('postgres:16-alpine').start(), (container) => container.stop());
    const [assetDatabase, userDatabase] = await Promise.all([
      database(),
      database(),
      owned(tester.setup(), () => tester.destroy()),
    ]);
    const databasePool = async (connectionString: string) => {
      const { pool } = await owned(Promise.resolve(openPool(connectionString)), ({ close }) =>
        close()
      );
      return pool;
    };
    const userPool = await databasePool(userDatabase.getConnectionUri());
    const assetPool = await databasePool(assetDatabase.getConnectionUri());
    await migrate(drizzle(userPool), {
      migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
    });
    const asset = assetFixture();
    fixture = asset;
    const descriptor = descriptorSchema.parse(await asset.call('describe'));
    const broker = await owned(
      new GenericContainer('nats:2.10-alpine')
        .withCopyContentToContainer([
          { content: descriptor.brokerConfiguration, target: '/etc/nats/asset.conf' },
        ])
        .withCommand(['-c', '/etc/nats/asset.conf'])
        .withExposedPorts(4222)
        .withWaitStrategy(Wait.forLogMessage('Server is ready'))
        .start(),
      (container) => container.stop()
    );
    const natsUrl = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
    const client = (credentials: { user?: string; pass?: string; inboxPrefix?: string } = {}) =>
      owned(connect({ servers: natsUrl, ...credentials }), (connection) => connection.close());
    const manager = await (await client()).jetstreamManager();
    await manager.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await manager.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    await manager.streams.add({
      name: 'ASSET',
      subjects: ['asset.analysis-input.>', 'asset.capabilities'],
    });
    const s3 = tester.getS3();
    const assetUrl = z.object({ url: z.string().url() }).parse(
      await asset.call('configure', {
        databaseUrl: assetDatabase.getConnectionUri(),
        natsUrl,
        storage: {
          endpoint: s3.endpoints.fromHost,
          accessKeyId: s3.options.accessKey,
          secretAccessKey: s3.options.secretKey,
          bucket: options.bucket,
        },
      })
    ).url;
    const operator = await client({
      user: descriptor.operator.user,
      pass: descriptor.operator.password,
    });
    const application = await client({
      user: descriptor.application.user,
      pass: descriptor.application.password,
      inboxPrefix: '_ASSET_INBOX.user',
    });
    await asset.call('start-commands');
    const config: Config = {
      port: 3009,
      nodeEnv: 'test',
      databaseUrl: userDatabase.getConnectionUri(),
      natsUrl,
      natsStream: 'WALLPAPER',
      otelServiceName: 'user-test',
      profileHandleMinLength: 1,
      profileHandleMaxLength: 20,
      profileDisplayNameMaxLength: 80,
      profileBiographyMaxLength: 5000,
      profileRetainedAliasLimit: 3,
      profileEvidenceRetentionDays: 30,
      profilePictureMaxBytes: 5242880,
      profilePictureMaxPixels: 16000000,
      profilePictureMaxDecodedBytes: 67108864,
      profilePictureImportTimeoutMs: 10000,
      profilePictureImportHosts: ['img.clerk.com'],
      assetServiceUrl: assetUrl,
      assetFirstSourceServiceToken: descriptor.firstSourceToken,
      attachmentWorkflow: {
        credential: descriptor.application,
        contributorErasure: { credential: descriptor.contributorErasure.user },
        erasureLedger: { credential: descriptor.erasureLedger.user },
        operatorNotification: options.operatorNotification,
        ...descriptor.delivery,
      },
    };
    return {
      config,
      delivery: descriptor.delivery,
      assetUrl,
      userPool,
      assetPool,
      operator,
      application,
      control: (operation: string) => asset.call(operation),
      close,
    };
  };
  try {
    return await start();
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
