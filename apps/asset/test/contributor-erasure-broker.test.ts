import {
  CONTRIBUTOR_ERASED_SUBJECT,
  CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER,
  CONTRIBUTOR_ERASURE_RESULTS_CONSUMER,
  CONTRIBUTOR_ERASURE_STREAM,
  CONTRIBUTOR_ERASURE_USER_INBOX,
  CONTRIBUTOR_ERASURE_WALLPAPER_INBOX,
  ERASE_CONTRIBUTOR_SUBJECT,
} from '@wallpaperdb/events/schemas';
import { connect, type NatsConnection } from 'nats';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  provisionAssetBroker,
  provisionContributorErasure,
  renderBrokerConfiguration,
} from '../src/adapters/commands/index.js';
import { parseAuthority } from '../src/authority.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

describe('contributor erasure broker', drivingAdapterIntegrationTests, () => {
  const authority = parseAuthority(authorityFixture());
  const connections: NatsConnection[] = [];
  let container: StartedTestContainer;
  let operator: NatsConnection;
  async function connectAs(login?: { user: string; password: string }, inboxPrefix?: string) {
    const connection = await connect({
      servers: `nats://${container.getHost()}:${container.getMappedPort(4222)}`,
      user: login?.user,
      pass: login?.password,
      inboxPrefix,
      reconnect: false,
    });
    connections.push(connection);
    return connection;
  }
  const asUser = () => connectAs(authority.contributorErasure.user, CONTRIBUTOR_ERASURE_USER_INBOX);
  const asWallpaper = () =>
    connectAs(authority.contributorErasure.wallpaper, CONTRIBUTOR_ERASURE_WALLPAPER_INBOX);
  const streamInfo = async () =>
    (await operator.jetstreamManager()).streams.info(CONTRIBUTOR_ERASURE_STREAM);

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.10-alpine')
      .withCopyContentToContainer([
        { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
      ])
      .withCommand(['-c', '/etc/nats/asset.conf'])
      .withExposedPorts(4222)
      .withWaitStrategy(Wait.forLogMessage('Server is ready'))
      .start();
    operator = await connectAs(authority.contributorErasure.operator);
    await provisionContributorErasure(operator, authority);
  });
  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
    await container?.stop();
  });

  it('carries the command to Wallpaper and the result to User', async () => {
    const user = await asUser();
    const wallpaper = await asWallpaper();
    await user.jetstream().publish(ERASE_CONTRIBUTOR_SUBJECT, 'command');
    const commands = await wallpaper
      .jetstream()
      .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER);
    const command = await commands.next({ expires: 5000 });
    expect(command?.string()).toBe('command');
    expect(await command?.ackAck()).toBe(true);
    await wallpaper.jetstream().publish(CONTRIBUTOR_ERASED_SUBJECT, 'result');
    const results = await user
      .jetstream()
      .consumers.get(CONTRIBUTOR_ERASURE_STREAM, CONTRIBUTOR_ERASURE_RESULTS_CONSUMER);
    const result = await results.next({ expires: 5000 });
    expect(result?.string()).toBe('result');
    expect(await result?.ackAck()).toBe(true);
  });

  it("refuses the other side's messages and all management", async () => {
    const management = [
      `$JS.API.STREAM.UPDATE.${CONTRIBUTOR_ERASURE_STREAM}`,
      `$JS.API.STREAM.PURGE.${CONTRIBUTOR_ERASURE_STREAM}`,
      `$JS.API.STREAM.MSG.GET.${CONTRIBUTOR_ERASURE_STREAM}`,
      `$JS.API.CONSUMER.CREATE.${CONTRIBUTOR_ERASURE_STREAM}`,
    ];
    for (const [connection, denied] of [
      [
        await asUser(),
        [
          CONTRIBUTOR_ERASED_SUBJECT,
          `$JS.API.CONSUMER.MSG.NEXT.${CONTRIBUTOR_ERASURE_STREAM}.${CONTRIBUTOR_ERASURE_COMMANDS_CONSUMER}`,
        ],
      ],
      [
        await asWallpaper(),
        [
          ERASE_CONTRIBUTOR_SUBJECT,
          `$JS.API.CONSUMER.MSG.NEXT.${CONTRIBUTOR_ERASURE_STREAM}.${CONTRIBUTOR_ERASURE_RESULTS_CONSUMER}`,
        ],
      ],
    ] as const)
      for (const subject of [...denied, ...management])
        await expect(connection.request(subject, '{}', { timeout: 500 })).rejects.toMatchObject({
          code: 'PERMISSIONS_VIOLATION',
        });
  });

  it('ignores a command from any other account', async () => {
    const before = (await streamInfo()).state.last_seq;
    const application = authority.applications.user?.credentials[0];
    if (!application) throw new Error('Expected the User application');
    const legacy = await connectAs();
    legacy.publish(ERASE_CONTRIBUTOR_SUBJECT, 'spoofed');
    await legacy.flush();
    await expect(
      (await connectAs(application, '_ASSET_INBOX.user')).request(ERASE_CONTRIBUTOR_SUBJECT, '{}', {
        timeout: 500,
      })
    ).rejects.toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
    expect((await streamInfo()).state.last_seq).toBe(before);
  });

  it('keeps messages when provisioning repeats, and an age limit that an operator raised', async () => {
    const manager = await operator.jetstreamManager();
    const day = 86_400_000_000_000;
    const { seq } = await (await asUser()).jetstream().publish(ERASE_CONTRIBUTOR_SUBJECT, 'kept');
    await provisionContributorErasure(operator, authority);
    expect((await streamInfo()).config.max_age).toBe(7 * day);
    await manager.streams.update(CONTRIBUTOR_ERASURE_STREAM, { max_age: 21 * day });
    await provisionContributorErasure(operator, authority);
    expect((await streamInfo()).config.max_age).toBe(21 * day);
    expect((await manager.streams.getMessage(CONTRIBUTOR_ERASURE_STREAM, { seq })).string()).toBe(
      'kept'
    );
    await manager.streams.update(CONTRIBUTOR_ERASURE_STREAM, { max_age: day });
    await expect(provisionContributorErasure(operator, authority)).rejects.toThrow(
      'Unsafe protected stream configuration'
    );
    await manager.streams.update(CONTRIBUTOR_ERASURE_STREAM, { max_age: 7 * day });
  });

  it('refuses an Asset command stream that would expire pending commands', async () => {
    const { user, password } = authority.broker.operator;
    const connection = await connectAs({ user: `${user}_user`, password });
    await provisionAssetBroker(connection, authority, 'user');
    const manager = await connection.jetstreamManager();
    await manager.streams.update('ASSET_COMMANDS', { max_age: 300_000_000_000 });
    await expect(provisionAssetBroker(connection, authority, 'user')).rejects.toThrow(
      'Unsafe protected stream configuration'
    );
  });
});
