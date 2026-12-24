import { GenericContainer, Wait } from 'testcontainers';
import { connect, StringCodec, type NatsConnection } from 'nats';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import { renderBrokerConfiguration, provisionAssetBroker } from '../src/adapters/commands/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

function deleteAuthority() {
  const raw = authorityFixture();
  raw.applications.user.allowedOperations.push('delete', 'erase-owner');
  raw.applications.wallpaper.allowedOperations.push('delete');
  return raw;
}
const authority = parseAuthority(deleteAuthority());
let container: Awaited<ReturnType<GenericContainer['start']>>;
const connections: NatsConnection[] = [];
let url: string;
async function connection(user?: string, pass?: string, inboxPrefix?: string) {
  const connection = await connect({ servers: url, user, pass, inboxPrefix, reconnect: false });
  connections.push(connection);
  return connection;
}
async function configurationLoadedAt() {
  const response = await fetch(
    `http://${container.getHost()}:${container.getMappedPort(8222)}/varz`
  );
  return ((await response.json()) as { config_load_time: string }).config_load_time;
}
/** Resolves once the broker has finished the reload, because a client that connects
 * while it is still being applied can be closed after its connection succeeded. */
async function reloadBroker(configuration: string) {
  const previous = await configurationLoadedAt();
  await container.copyContentToContainer([
    { content: configuration, target: '/etc/nats/asset.conf' },
  ]);
  await container.exec(['sh', '-c', 'kill -HUP 1']);
  await expect.poll(configurationLoadedAt, { timeout: 3000 }).not.toBe(previous);
}
beforeAll(async () => {
  container = await new GenericContainer('nats:2.10-alpine')
    .withCopyContentToContainer([
      { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
    ])
    .withCommand(['-c', '/etc/nats/asset.conf'])
    .withExposedPorts(4222, 8222)
    .withWaitStrategy(Wait.forLogMessage('Server is ready'))
    .start();
  url = `nats://${container.getHost()}:${container.getMappedPort(4222)}`;
  for (const application of Object.values(authority.applications)) {
    const operator = await connection(application.operatorUser, 'operator-secret');
    await provisionAssetBroker(operator, authority, application.id);
  }
});
afterAll(async () => {
  await Promise.all(connections.map((client) => client.close()));
  await container?.stop();
});
it(
  'isolates application publication and each filtered result consumer from all alternate ingress and control planes',
  drivingAdapterIntegrationTests,
  async () => {
    const user = await connection('user-1', 'user-secret', '_ASSET_INBOX.user');
    const wallpaper = await connection('wallpaper-1', 'wallpaper-secret', '_ASSET_INBOX.wallpaper');
    const service = await connection(
      'asset-service_user',
      'service-secret',
      '_ASSET_INBOX.service'
    );
    const operator = await connection('asset-operator_user', 'operator-secret');
    const legacy = await connection();
    const codec = StringCodec();
    const manager = await operator.jetstreamManager();
    await user.jetstream().publish('asset.commands.user.create', codec.encode('trusted-user'));
    await user.jetstream().publish('asset.commands.user.delete', codec.encode('trusted-delete'));
    await user
      .jetstream()
      .publish('asset.commands.user.erase-owner', codec.encode('trusted-erase'));
    await expect(
      wallpaper.request('asset.commands.wallpaper.erase-owner', codec.encode('{}'), {
        timeout: 200,
      })
    ).rejects.toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
    for (const target of [
      'asset.commands.wallpaper.create',
      'asset.commands.wallpaper.delete',
      'asset.commands.wallpaper.erase-owner',
      'asset.commands.user.delete.extra',
      'asset.commands.delete',
      'asset.commands.user',
      'asset.replay.user.delete',
      'asset.results.user',
      'asset.quarantine',
      'asset.operator.notifications',
      '$JS.API.STREAM.CREATE.HIJACK',
      '$JS.API.STREAM.UPDATE.ASSET_COMMANDS',
      '$JS.API.STREAM.PURGE.ASSET_COMMANDS',
      '$JS.API.STREAM.MSG.GET.ASSET_COMMANDS',
      '$JS.API.CONSUMER.CREATE.ASSET_COMMANDS',
      '$JS.API.CONSUMER.DELETE.ASSET_COMMANDS.commands_user',
      '$JS.API.CONSUMER.MSG.NEXT.ASSET_COMMANDS.commands_user',
      '$JS.API.STREAM.SNAPSHOT.ASSET_COMMANDS',
      '$JS.API.CONSUMER.MSG.NEXT.ASSET_RESULTS.results_wallpaper',
      '$JS.ACK.ASSET_RESULTS.results_wallpaper.1.1.1.1.0',
    ]) {
      await expect(
        user.request(target, codec.encode('{}'), { timeout: 200 })
      ).rejects.toMatchObject({
        code: 'PERMISSIONS_VIOLATION',
      });
    }
    await expect(
      wallpaper
        .jetstream()
        .publish('asset.commands.user.create', codec.encode('spoof'), { timeout: 200 })
    ).rejects.toThrow();
    await legacy
      .jetstream()
      .publish('asset.commands.user.create', codec.encode('legacy-spoof'), { timeout: 200 })
      .catch(() => undefined);
    await legacy
      .jetstream()
      .publish('asset.commands.user.delete', codec.encode('legacy-delete'), { timeout: 200 })
      .catch(() => undefined);
    expect((await manager.streams.info('ASSET_COMMANDS')).state.messages).toBe(3);
    await service.jetstream().publish('asset.results.user', codec.encode('user-result'));
    const wallpaperService = await connection(
      'asset-service_wallpaper',
      'service-secret',
      '_ASSET_INBOX.service'
    );
    await wallpaperService
      .jetstream()
      .publish('asset.results.wallpaper', codec.encode('wallpaper-result'));
    const userResults = await user.jetstream().consumers.get('ASSET_RESULTS', 'results_user');
    const message = await userResults.next({ expires: 1000 });
    expect(message?.string()).toBe('user-result');
    message?.ack();
    expect(await userResults.next({ expires: 1000 })).toBeNull();
    await expect(
      user.jetstream().consumers.get('ASSET_RESULTS', 'results_wallpaper')
    ).rejects.toThrow();
    await expect(
      legacy.jetstream().consumers.get('ASSET_RESULTS', 'results_user')
    ).rejects.toThrow();
    expect(
      (await manager.consumers.info('ASSET_RESULTS', 'results_user')).config.filter_subject
    ).toBe('asset.results.user');
  }
);

it(
  'adds a newly granted operation to a stream provisioned without it and keeps its messages',
  drivingAdapterIntegrationTests,
  async () => {
    const operator = await connection('asset-operator_wallpaper', 'operator-secret');
    const manager = await operator.jetstreamManager();
    const wallpaper = await connection('wallpaper-1', 'wallpaper-secret', '_ASSET_INBOX.wallpaper');
    await wallpaper.jetstream().publish('asset.commands.wallpaper.create', 'before-the-grant');
    const { messages } = (await manager.streams.info('ASSET_COMMANDS')).state;
    const raw = deleteAuthority();
    raw.applications.wallpaper.allowedOperations.push('erase-owner');
    try {
      await provisionAssetBroker(operator, parseAuthority(raw), 'wallpaper');
      const upgraded = await manager.streams.info('ASSET_COMMANDS');
      expect(upgraded.config.subjects).toEqual([
        'asset.commands.wallpaper.create',
        'asset.commands.wallpaper.delete',
        'asset.commands.wallpaper.erase-owner',
      ]);
      expect(upgraded.state.messages).toBe(messages);
    } finally {
      await provisionAssetBroker(operator, authority, 'wallpaper');
    }
  }
);

it(
  'cannot use permitted JetStream APIs to reflect replies into another application or a command subject',
  drivingAdapterIntegrationTests,
  async () => {
    const user = await connection('user-1', 'user-secret', '_ASSET_INBOX.user');
    const service = await connection(
      'asset-service_user',
      'service-secret',
      '_ASSET_INBOX.service'
    );
    const operator = await connection('asset-operator_user', 'operator-secret');
    const manager = await operator.jetstreamManager();
    const victimOperator = await connection('asset-operator_wallpaper', 'operator-secret');
    const observed = [
      'asset.commands.wallpaper.create',
      'asset.results.wallpaper',
      '_ASSET_INBOX.wallpaper.attack',
    ].map(
      (subject) =>
        new Promise<string | undefined>((resolve, reject) => {
          victimOperator.subscribe(subject, {
            max: 1,
            timeout: 1000,
            callback: (error, message) => {
              if (error?.code === 'TIMEOUT') resolve(undefined);
              else if (error) reject(error);
              else resolve(message.string());
            },
          });
        })
    );
    await victimOperator.flush();
    const commandCount = (await manager.streams.info('ASSET_COMMANDS')).state.messages;
    const resultCount = (await manager.streams.info('ASSET_RESULTS')).state.messages;
    await service.jetstream().publish('asset.results.user', 'private-user-result');
    user.publish(
      '$JS.API.CONSUMER.MSG.NEXT.ASSET_RESULTS.results_user',
      JSON.stringify({ batch: 1, expires: 1000000000 }),
      { reply: 'asset.results.wallpaper' }
    );
    user.publish('$JS.API.CONSUMER.INFO.ASSET_RESULTS.results_user', '{}', {
      reply: 'asset.commands.wallpaper.create',
    });
    user.publish('$JS.API.CONSUMER.INFO.ASSET_RESULTS.results_user', '{}', {
      reply: '_ASSET_INBOX.wallpaper.attack',
    });
    await user.flush();
    expect(await Promise.all(observed)).toEqual([undefined, undefined, undefined]);
    await expect
      .poll(async () => (await manager.streams.info('ASSET_COMMANDS')).state.messages, {
        timeout: 1500,
      })
      .toBe(commandCount);
    expect((await manager.streams.info('ASSET_RESULTS')).state.messages).toBe(resultCount + 1);
  }
);

it(
  'denies direct reads of another application and retains application identity through credential overlap and revocation',
  drivingAdapterIntegrationTests,
  async () => {
    const old = await connection('user-1', 'user-secret', '_ASSET_INBOX.user');
    for (const subject of [
      'asset.results.wallpaper',
      '_ASSET_INBOX.wallpaper.>',
      '_ASSET_INBOX.service.>',
      'asset.commands.>',
    ]) {
      const denied = new Promise<unknown>((resolve) => {
        old.subscribe(subject, { timeout: 1000, callback: (error) => resolve(error) });
      });
      await old.flush();
      expect(await denied).toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
    }
    const raw = deleteAuthority();
    raw.applications.user.credentials.push({
      user: 'user-2',
      password: 'rotated-secret',
      revision: '2',
    });
    await reloadBroker(renderBrokerConfiguration(parseAuthority(raw)));
    const current = await connection('user-2', 'rotated-secret', '_ASSET_INBOX.user');
    await old.jetstream().publish('asset.commands.user.create', 'old-generation');
    await current.jetstream().publish('asset.commands.user.create', 'new-generation');
    raw.applications.user.credentials.shift();
    await reloadBroker(renderBrokerConfiguration(parseAuthority(raw)));
    await expect.poll(() => old.isClosed(), { timeout: 3000 }).toBe(true);
    await expect(connection('user-1', 'user-secret', '_ASSET_INBOX.user')).rejects.toMatchObject({
      code: 'AUTHORIZATION_VIOLATION',
    });
    await current.jetstream().publish('asset.commands.user.create', 'still-same-application');
    const operator = await connection('asset-operator_user', 'operator-secret');
    const manager = await operator.jetstreamManager();
    expect((await manager.streams.info('ASSET_COMMANDS')).config.subjects).toEqual([
      'asset.commands.user.create',
      'asset.commands.user.delete',
      'asset.commands.user.erase-owner',
    ]);
  }
);

it.each([
  ['ASSET_COMMANDS', 7],
  ['ASSET_RESULTS', 7],
  ['ASSET_OPERATIONS', 7],
  ['ASSET_QUARANTINE', 14],
] as const)(
  'limits an existing unlimited %s to %i days, keeps recent messages and respects a raised limit',
  drivingAdapterIntegrationTests,
  async (stream, limit) => {
    const day = 24 * 60 * 60 * 1_000_000_000;
    const { user } = authority.applications;
    if (!user) throw new Error('Missing user application');
    const operator = await connection(user.operatorUser, 'operator-secret');
    const manager = await operator.jetstreamManager();
    const provision = () => provisionAssetBroker(operator, authority, user.id);
    const age = async () => (await manager.streams.info(stream)).config.max_age;
    const { subjects } = (await manager.streams.update(stream, { max_age: 0 })).config;
    const { seq } = await operator.jetstream().publish(subjects[0] ?? '', 'recent work');
    try {
      await provision();
      expect(await age()).toBe(limit * day);
      expect((await manager.streams.getMessage(stream, { seq })).string()).toBe('recent work');

      await manager.streams.update(stream, { max_age: 60 * day });
      await provision();
      expect(await age()).toBe(60 * day);

      await manager.streams.update(stream, { max_age: day });
      await expect(provision()).rejects.toThrow(`Unsafe protected stream configuration: ${stream}`);
      expect(await age()).toBe(day);
    } finally {
      await manager.streams.update(stream, { max_age: limit * day });
    }
  }
);
