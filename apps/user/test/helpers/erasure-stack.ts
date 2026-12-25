import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  ERASURE_LEDGER_STREAM,
  EraseContributorSchema,
  ErasureLedgerEntrySchema,
} from '@wallpaperdb/events/schemas';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { connect, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { expect } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import { ErasureFailure } from '../../src/capabilities/erasure/index.js';
import type { Config } from '../../src/config.js';
import { assetFixture } from './asset-fixture.js';
import { profilePolicy } from './profiles.js';

const login = z.object({ user: z.string(), password: z.string() });
const descriptorSchema = z.object({
  brokerConfiguration: z.string(),
  delivery: z.object({
    maxAttempts: z.number(),
    retryDelayMs: z.number(),
    pollMs: z.number(),
    shutdownTimeoutMs: z.number(),
  }),
  application: login.passthrough(),
  operator: login,
  contributorErasure: z.object({ user: login, wallpaper: login }),
  erasureLedger: z.object({ operator: login, user: login }),
});
const commandSchema = z
  .object({ id: z.string(), source: z.string(), data: EraseContributorSchema })
  .passthrough();
export type EraseContributorCommand = z.infer<typeof commandSchema>;
type Sql = ReturnType<typeof postgres>;

/** The real Asset, broker accounts and User. The test plays Wallpaper, whose own suite covers its
 * side of the same messages. */
export async function startErasureStack() {
  const fixture = assetFixture();
  let app: FastifyInstance | undefined;
  const releases: (() => unknown)[] = [];
  const defer = <A>(value: A, release: (value: A) => unknown) => {
    releases.push(() => release(value));
    return value;
  };
  const close = async () => {
    // Asset needs its dependencies to stop cleanly.
    const errors: unknown[] = [];
    for (const release of [() => app?.close(), () => fixture.close(), ...releases.reverse()])
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length) throw new AggregateError(errors, 'Erasure stack cleanup failed');
  };
  const database = async () => {
    const container = defer(
      await new PostgreSqlContainer('postgres:16-alpine').start(),
      (started: StartedPostgreSqlContainer) => started.stop()
    );
    const url = container.getConnectionUri().replace('localhost', '127.0.0.1');
    const sql = defer(postgres(url, { onnotice: () => {} }), (sql: Sql) => sql.end());
    const run = async (command: string) => {
      const { exitCode, output } = await container.exec(['sh', '-c', command]);
      if (exitCode !== 0) throw new Error(output);
    };
    const target = `-U ${container.getUsername()} -d ${container.getDatabase()}`;
    return {
      url,
      sql,
      backUp: () => run(`pg_dump ${target} -Fc -f /tmp/backup`),
      /** Its writers must be stopped. */
      restore: () =>
        run(`pg_restore ${target} --clean --if-exists --single-transaction /tmp/backup`),
    };
  };
  const start = async () => {
    const descriptor = descriptorSchema.parse(await fixture.call('describe'));
    const [user, asset, broker] = await Promise.all([
      database(),
      database(),
      new GenericContainer('nats:2.10-alpine')
        .withCopyContentToContainer([
          { content: descriptor.brokerConfiguration, target: '/etc/nats/asset.conf' },
        ])
        .withCommand(['-c', '/etc/nats/asset.conf'])
        .withExposedPorts(4222)
        .withWaitStrategy(Wait.forLogMessage('Server is ready'))
        .start()
        .then((started) => defer(started, (value: StartedTestContainer) => value.stop())),
    ]);
    const natsUrl = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
    const connectAs = async (as?: z.infer<typeof login>, inboxPrefix?: string) =>
      defer(
        await connect({ servers: natsUrl, user: as?.user, pass: as?.password, inboxPrefix }),
        (connection: NatsConnection) => connection.close()
      );
    await migrate(drizzle(user.sql), { migrationsFolder: './drizzle' });
    const legacy = await (await connectAs()).jetstreamManager();
    await legacy.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await legacy.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    await legacy.streams.add({
      name: 'ASSET',
      subjects: ['asset.analysis-input.>', 'asset.capabilities'],
    });
    const unused = { accessKeyId: 'unused', secretAccessKey: 'unused' };
    await fixture.call('configure', {
      databaseUrl: asset.url,
      natsUrl,
      storage: { endpoint: 'http://127.0.0.1:1', bucket: 'unused', ...unused },
    });
    const operator = await connectAs(descriptor.operator);
    const ledger = await connectAs(descriptor.erasureLedger.operator);
    const wallpaper = await connectAs(
      descriptor.contributorErasure.wallpaper,
      CONTRIBUTOR_ERASURE_WALLPAPER_INBOX
    );
    const commands = await wallpaper
      .jetstream()
      .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER);
    const attachmentWorkflow = {
      ...descriptor.delivery,
      credential: descriptor.application,
      contributorErasure: { credential: descriptor.contributorErasure.user },
      erasureLedger: { credential: descriptor.erasureLedger.user },
      operatorNotification: { url: 'http://127.0.0.1:1/events', token: 'unused' },
    };
    const config: Config = {
      ...profilePolicy,
      port: 3009,
      nodeEnv: 'test',
      databaseUrl: user.url,
      natsUrl,
      natsStream: 'WALLPAPER',
      otelServiceName: 'user-erasure-roundtrip',
      profilePictureImportTimeoutMs: 10_000,
      profilePictureImportHosts: ['img.clerk.com'],
      attachmentWorkflow,
    };
    return { user, asset, natsUrl, operator, ledger, wallpaper, commands, config };
  };
  const { user, asset, natsUrl, operator, ledger, wallpaper, commands, config } =
    await start().catch(async (error: unknown) => {
      await close();
      throw error;
    });

  const clerk = { available: false };
  const startUser = async () => {
    app = await createApp(config, {
      identities: {
        getIdentity: () => Effect.succeed({ displayName: 'Ada', firstName: null, lastName: null }),
      },
      identityDeletion: {
        delete: () =>
          Effect.suspend(() =>
            clerk.available
              ? Effect.void
              : Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: null }))
          ),
      },
    });
    return app;
  };
  const stopUser = async () => app?.close();
  return {
    fixture,
    clerk,
    config,
    natsUrl,
    user,
    asset,
    operator,
    wallpaper,
    startUser,
    stopUser,
    restartUser: async () => {
      await stopUser();
      return startUser();
    },
    close,
    as: (id: string) => ({
      authorization: `Bearer ${Buffer.from(JSON.stringify({ id })).toString('base64')}`,
    }),
    /** The next command that reaches Wallpaper. */
    receive: async (expires = 20_000): Promise<EraseContributorCommand> => {
      const message = await commands.next({ expires });
      if (!message) throw new Error('No command for Wallpaper');
      message.ack();
      return commandSchema.parse(message.json());
    },
    /** Wallpaper's answer. */
    confirm: ({ id, source, data }: EraseContributorCommand, deletedWallpapers: number) =>
      wallpaper.jetstream().publish(
        CONTRIBUTOR_ERASED_SUBJECT,
        JSON.stringify({
          specversion: '1.0',
          id: `contributor-erased:${data.commandId}`,
          source: 'https://wallpaperdb/wallpaper',
          type: CONTRIBUTOR_ERASED_SUBJECT,
          time: new Date().toISOString(),
          datacontenttype: 'application/json',
          correlationid: data.commandId,
          causationid: id,
          causationsource: source,
          data: { commandId: data.commandId, deletedWallpapers },
        })
      ),
    makeDue: (target: 'wallpapers' | 'assets') =>
      user.sql`update erasure_commands set next_attempt_at = now() where target = ${target}`,
    openCommands: async (target: 'wallpapers' | 'assets') =>
      user.sql<
        { id: string; attempts: number }[]
      >`select id, attempts from erasure_commands where target = ${target}`,
    liveAssets: async () =>
      (await asset.sql`select id from owned_assets where owner_subject = 'user_private'`).length,
    ledgerEntries: async () => {
      const { streams } = await ledger.jetstreamManager();
      const { state } = await streams.info(ERASURE_LEDGER_STREAM);
      return Promise.all(
        Array.from({ length: state.messages }, async (_, index) => {
          const message = await streams.getMessage(ERASURE_LEDGER_STREAM, {
            seq: state.first_seq + index,
          });
          expect(message.subject + message.header.toString()).not.toContain('private');
          return ErasureLedgerEntrySchema.parse(message.json());
        })
      );
    },
  };
}
