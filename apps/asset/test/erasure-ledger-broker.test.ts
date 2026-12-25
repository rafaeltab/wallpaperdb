import {
  ERASURE_LEDGER_RETENTION_MS,
  ERASURE_LEDGER_STREAM,
  ERASURE_LEDGER_SUBJECT,
  ERASURE_LEDGER_USER_INBOX,
} from '@wallpaperdb/events/schemas';
import { connect, type NatsConnection } from 'nats';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  provisionErasureLedger,
  renderBrokerConfiguration,
} from '../src/adapters/commands/index.js';
import { parseAuthority } from '../src/authority.js';
import { authorityFixture } from './fixtures/authority.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

const day = 86_400_000_000_000;

describe('erasure ledger broker', drivingAdapterIntegrationTests, () => {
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
  const asUser = () => connectAs(authority.erasureLedger.user, ERASURE_LEDGER_USER_INBOX);
  const streamInfo = async () =>
    (await operator.jetstreamManager()).streams.info(ERASURE_LEDGER_STREAM);

  beforeAll(async () => {
    container = await new GenericContainer('nats:2.10-alpine')
      .withCopyContentToContainer([
        { content: renderBrokerConfiguration(authority), target: '/etc/nats/asset.conf' },
      ])
      .withCommand(['-c', '/etc/nats/asset.conf'])
      .withExposedPorts(4222)
      .withWaitStrategy(Wait.forLogMessage('Server is ready'))
      .start();
    operator = await connectAs(authority.erasureLedger.operator);
    await provisionErasureLedger(operator);
  });
  afterAll(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
    await container?.stop();
  });

  it('keeps entries for exactly 21 days', async () => {
    expect(ERASURE_LEDGER_RETENTION_MS * 1_000_000).toBe(21 * day);
    expect((await streamInfo()).config).toMatchObject({
      max_age: 21 * day,
      storage: 'file',
      discard: 'new',
    });
  });

  it('lets nobody remove an entry, not even the operator', async () => {
    const { seq } = await (await asUser()).jetstream().publish(ERASURE_LEDGER_SUBJECT, 'entry');
    const { streams } = await operator.jetstreamManager();
    await expect(streams.deleteMessage(ERASURE_LEDGER_STREAM, seq)).rejects.toThrow();
    await expect(streams.purge(ERASURE_LEDGER_STREAM)).rejects.toThrow();
    const manager = await (await asUser()).jetstreamManager({ checkAPI: false });
    expect((await manager.streams.info(ERASURE_LEDGER_STREAM)).state.last_seq).toBe(seq);
    expect((await manager.streams.getMessage(ERASURE_LEDGER_STREAM, { seq })).string()).toBe(
      'entry'
    );
  });

  it('refuses all management by User', async () => {
    const user = await asUser();
    for (const operation of ['UPDATE', 'PURGE', 'DELETE', 'CREATE', 'MSG.DELETE'])
      await expect(
        user.request(`$JS.API.STREAM.${operation}.${ERASURE_LEDGER_STREAM}`, '{}', { timeout: 500 })
      ).rejects.toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
  });

  it('ignores an entry from any other account', async () => {
    const before = (await streamInfo()).state.last_seq;
    const legacy = await connectAs();
    legacy.publish(ERASURE_LEDGER_SUBJECT, 'spoofed');
    await legacy.flush();
    await expect(
      (await connectAs(authority.contributorErasure.user)).request(ERASURE_LEDGER_SUBJECT, '{}', {
        timeout: 500,
      })
    ).rejects.toMatchObject({ code: 'PERMISSIONS_VIOLATION' });
    expect((await streamInfo()).state.last_seq).toBe(before);
  });

  it('keeps entries and the creation time when provisioning repeats', async () => {
    const before = await streamInfo();
    await provisionErasureLedger(operator);
    const after = await streamInfo();
    expect(after.created).toBe(before.created);
    expect(after.state.messages).toBe(before.state.messages);
  });

  it.each([20, 22])('refuses an existing ledger that keeps entries for %i days', async (days) => {
    const { streams } = await operator.jetstreamManager();
    await streams.update(ERASURE_LEDGER_STREAM, { max_age: days * day });
    await expect(provisionErasureLedger(operator)).rejects.toThrow('Unsafe erasure ledger');
    await streams.update(ERASURE_LEDGER_STREAM, { max_age: 21 * day });
  });

  it('refuses an existing ledger whose entries can be removed', async () => {
    const { streams } = await operator.jetstreamManager();
    await streams.delete(ERASURE_LEDGER_STREAM);
    await streams.add({
      name: ERASURE_LEDGER_STREAM,
      subjects: [ERASURE_LEDGER_SUBJECT],
      max_age: 21 * day,
    });
    await expect(provisionErasureLedger(operator)).rejects.toThrow('Unsafe erasure ledger');
  });
});
