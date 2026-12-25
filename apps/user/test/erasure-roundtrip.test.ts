import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  EraseContributorSchema,
  ERASURE_LEDGER_STREAM,
  ErasureLedgerEntrySchema,
} from '@wallpaperdb/events/schemas';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';
import { type Consumer, connect, type NatsConnection } from 'nats';
import postgres from 'postgres';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../src/app.js';
import { ErasureFailure } from '../src/capabilities/erasure/index.js';
import type { Config } from '../src/config.js';
import { assetFixture } from './helpers/asset-fixture.js';
import { profilePolicy } from './helpers/profiles.js';
import { serviceCompositionTests } from './helpers/tags.js';

const login = z.object({ user: z.string(), password: z.string() }).passthrough();
const descriptorSchema = z.object({
  brokerConfiguration: z.string(),
  delivery: z.object({
    maxAttempts: z.number(),
    retryDelayMs: z.number(),
    pollMs: z.number(),
    shutdownTimeoutMs: z.number(),
  }),
  application: login,
  operator: login,
  contributorErasure: z.object({ user: login, wallpaper: login }),
  erasureLedger: z.object({ operator: login, user: login }),
});
const commandSchema = z
  .object({ id: z.string(), source: z.string(), data: EraseContributorSchema })
  .passthrough();
type Command = z.infer<typeof commandSchema>;
type Sql = ReturnType<typeof postgres>;
const waiting = { timeout: 20_000 };

/** The real Asset, broker accounts and User. The test plays Wallpaper, whose own suite covers its
 * side of the same messages. */
describe('User erasure across services', { ...serviceCompositionTests, timeout: 90_000 }, () => {
  const releases: (() => unknown)[] = [];
  const defer = <A>(value: A, release: (value: A) => unknown) => {
    releases.push(() => release(value));
    return value;
  };
  const fixture = assetFixture();
  let natsUrl: string;
  let config: Config;
  let userSql: Sql;
  let assetSql: Sql;
  let operator: NatsConnection;
  let ledger: NatsConnection;
  let wallpaper: NatsConnection;
  let commands: Consumer;
  let app: FastifyInstance | undefined;
  let clerkAvailable = false;

  const database = async () => {
    const container = defer(
      await new PostgreSqlContainer('postgres:16-alpine').start(),
      (started: StartedPostgreSqlContainer) => started.stop()
    );
    const url = container.getConnectionUri().replace('localhost', '127.0.0.1');
    return { url, sql: defer(postgres(url, { onnotice: () => {} }), (sql: Sql) => sql.end()) };
  };
  const connectAs = async (as?: z.infer<typeof login>, inboxPrefix?: string) =>
    defer(
      await connect({ servers: natsUrl, user: as?.user, pass: as?.password, inboxPrefix }),
      (connection: NatsConnection) => connection.close()
    );

  beforeAll(async () => {
    const descriptor = descriptorSchema.parse(await fixture.call('describe'));
    const [userDatabase, assetDatabase, broker] = await Promise.all([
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
    natsUrl = `nats://${broker.getHost()}:${broker.getMappedPort(4222)}`;
    userSql = userDatabase.sql;
    assetSql = assetDatabase.sql;
    await migrate(drizzle(userSql), { migrationsFolder: './drizzle' });
    const legacy = await (await connectAs()).jetstreamManager();
    await legacy.streams.add({ name: 'WALLPAPER', subjects: ['wallpaper.>'] });
    await legacy.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    await legacy.streams.add({
      name: 'ASSET',
      subjects: ['asset.analysis-input.>', 'asset.capabilities'],
    });
    const unused = { accessKeyId: 'unused', secretAccessKey: 'unused' };
    await fixture.call('configure', {
      databaseUrl: assetDatabase.url,
      natsUrl,
      storage: { endpoint: 'http://127.0.0.1:1', bucket: 'unused', ...unused },
    });
    operator = await connectAs(descriptor.operator);
    ledger = await connectAs(descriptor.erasureLedger.operator);
    wallpaper = await connectAs(
      descriptor.contributorErasure.wallpaper,
      CONTRIBUTOR_ERASURE_WALLPAPER_INBOX
    );
    commands = await wallpaper
      .jetstream()
      .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER);
    config = {
      ...profilePolicy,
      port: 3009,
      nodeEnv: 'test',
      databaseUrl: userDatabase.url,
      natsUrl,
      natsStream: 'WALLPAPER',
      otelServiceName: 'user-erasure-roundtrip',
      profilePictureImportTimeoutMs: 10_000,
      profilePictureImportHosts: ['img.clerk.com'],
      attachmentWorkflow: {
        ...descriptor.delivery,
        credential: descriptor.application,
        contributorErasure: { credential: descriptor.contributorErasure.user },
        erasureLedger: { credential: descriptor.erasureLedger.user },
        operatorNotification: { url: 'http://127.0.0.1:1/events', token: 'unused' },
      },
    };
  }, 90_000);
  afterAll(async () => {
    // Asset needs its dependencies to stop cleanly.
    const errors: unknown[] = [];
    for (const release of [() => app?.close(), () => fixture.close(), ...releases.reverse()])
      try {
        await release();
      } catch (error) {
        errors.push(error);
      }
    if (errors.length) throw new AggregateError(errors, 'Erasure roundtrip cleanup failed');
  });

  const start = async () => {
    app = await createApp(config, {
      identities: {
        getIdentity: () => Effect.succeed({ displayName: 'Ada', firstName: null, lastName: null }),
      },
      identityDeletion: {
        delete: () =>
          Effect.suspend(() =>
            clerkAvailable
              ? Effect.void
              : Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: null }))
          ),
      },
    });
    return app;
  };
  const restart = async () => {
    await app?.close();
    return start();
  };
  const as = (id: string) => ({
    authorization: `Bearer ${Buffer.from(JSON.stringify({ id })).toString('base64')}`,
  });
  const receive = async (): Promise<Command> => {
    const message = await commands.next({ expires: 20_000 });
    if (!message) throw new Error('No command for Wallpaper');
    message.ack();
    return commandSchema.parse(message.json());
  };
  const confirm = ({ id, source, data }: Command, deletedWallpapers: number) =>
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
    );
  const makeDue = (target: 'wallpapers' | 'assets') =>
    userSql`update erasure_commands set next_attempt_at = now() where target = ${target}`;
  const openCommands = async (target: 'wallpapers' | 'assets') =>
    userSql<
      { id: string; attempts: number }[]
    >`select id, attempts from erasure_commands where target = ${target}`;
  const liveAssets = async () =>
    (await assetSql`select id from owned_assets where owner_subject = 'user_private'`).length;

  const ledgerEntries = async () => {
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
  };

  it('completes only after Wallpaper, Asset and Clerk confirmed, through refusals, repeats and restarts', async () => {
    let server = await start();
    const profile = await server.inject({
      method: 'POST',
      url: '/profile/me/ensure',
      headers: as('user_private'),
    });
    expect(profile.statusCode).toBe(200);
    const attach = async (key: string) => {
      const response = await server.inject({
        method: 'POST',
        url: '/profile/me/picture-attachments',
        headers: { ...as('user_private'), 'idempotency-key': key },
        payload: { expectedVersion: 1 },
      });
      expect(response.statusCode).toBe(202);
      return response.json<{ attachmentId: string }>().attachmentId;
    };
    await fixture.call('start-commands');
    await attach('created');
    await expect.poll(liveAssets, waiting).toBe(1);
    // From here Asset is down: a second creation and every erasure command wait for it.
    await fixture.call('stop-commands');
    const pending = await attach('pending');
    await expect
      .poll(
        () =>
          userSql`select status from picture_attachment_outbox where attachment_id = ${pending}`,
        waiting
      )
      .toEqual([{ status: 'published' }]);

    const erased = await server.inject({
      method: 'POST',
      url: '/profile/me/erasure',
      headers: as('user_private'),
    });
    expect(erased.statusCode).toBe(202);
    const { receiptToken } = erased.json<{ receiptToken: string }>();
    const receipt = async () => {
      const response = await server.inject({ url: `/erasure-status/${receiptToken}` });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    expect(await receipt()).toMatchObject({
      status: 'in-progress',
      stages: {
        wallpapers: { state: 'in-progress' },
        assets: { state: 'in-progress' },
        clerk: { state: 'in-progress' },
      },
    });

    const entry = { profileId: 'user_private', startedAt: expect.any(String) };
    await expect.poll(ledgerEntries, waiting).toEqual([entry]);

    // Wallpaper loses the first command; the next attempt is a new occurrence of the same command.
    const lost = await receive();
    expect(lost.data.contributorId).toBe('user_private');
    server = await restart();
    await makeDue('wallpapers');
    const repeated = await receive();
    expect(repeated.data).toEqual(lost.data);
    expect(repeated.id).not.toBe(lost.id);
    expect(repeated.correlationid).toBe(lost.correlationid);
    const { data, ...envelope } = repeated;
    expect(JSON.stringify([envelope, data.commandId])).not.toContain('private');
    await confirm(repeated, 3);
    await confirm(repeated, 3);
    await expect
      .poll(async () => (await receipt()).stages.wallpapers, waiting)
      .toEqual({ state: 'deleted', deletedCount: 3 });

    // Asset refuses the command, as it does without the erase-owner grant.
    await expect
      .poll(async () => (await openCommands('assets'))[0]?.attempts, waiting)
      .toBeGreaterThan(0);
    const [refused] = await openCommands('assets');
    if (!refused) throw new Error('Missing Asset command');
    await operator.jetstream().publish(
      'asset.results.user',
      JSON.stringify({
        specversion: '1.0',
        id: 'refusal',
        source: 'https://wallpaperdb/asset',
        type: 'asset.command.result',
        time: new Date().toISOString(),
        datacontenttype: 'application/json',
        causationsource: 'https://wallpaperdb/user',
        causationid: `${refused.id}:0`,
        correlationid: refused.id,
        data: {
          commandId: refused.id,
          applicationReference: refused.id,
          assetId: null,
          outcome: 'rejected',
          reason: 'forbidden-operation',
        },
      })
    );
    await expect
      .poll(async () => (await openCommands('assets'))[0]?.id, waiting)
      .not.toBe(refused.id);

    await fixture.call('start-commands');
    await makeDue('assets');
    await expect.poll(async () => (await receipt()).stages.assets.state, waiting).toBe('withdrawn');
    expect(await liveAssets()).toBe(0);
    await expect
      .poll(() => userSql`select id from picture_attachment_intents`, waiting)
      .toHaveLength(0);
    expect((await receipt()).status).toBe('in-progress');

    // Clerk answers last, so each service has to confirm once more.
    clerkAvailable = true;
    await userSql`update profile_erasures set next_attempt_at = now()`;
    const last = await receive();
    expect(last.data.commandId).not.toBe(repeated.data.commandId);
    expect(last.correlationid).toBe(repeated.correlationid);
    await expect
      .poll(async () => (await receipt()).stages.clerk, waiting)
      .toEqual({ state: 'deleted' });
    expect((await receipt()).status).toBe('in-progress');
    server = await restart();
    await confirm(last, 1);
    await expect.poll(async () => (await receipt()).status, waiting).toBe('completed');
    expect(await receipt()).toMatchObject({
      stages: { wallpapers: { deletedCount: 4 }, searchIndex: { state: 'requested' } },
      copiesExpireAt: null,
    });
    expect(await ledgerEntries()).toEqual([entry, entry]);
    expect(await userSql`select * from erasure_commands`).toEqual([]);
    expect(JSON.stringify(await userSql`select * from erasure_receipt_tokens`)).not.toContain(
      receiptToken
    );
  });

  it('quarantines a reference to an answer that it cannot read', async () => {
    await restart();
    const { seq } = await wallpaper.jetstream().publish(CONTRIBUTOR_ERASED_SUBJECT, 'private');
    await expect
      .poll(() => userSql`select payload, reason from picture_attachment_quarantine`, waiting)
      .toEqual([
        {
          payload: JSON.stringify({ stream: CONTRIBUTOR_ERASURE_STREAM, sequence: seq }),
          reason: 'invalid-erasure',
        },
      ]);
  });
});
