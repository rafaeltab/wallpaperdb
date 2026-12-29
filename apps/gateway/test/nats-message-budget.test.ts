import { once } from 'node:events';
import { connect } from 'node:net';
import { createInbox, headers } from 'nats';
import { GenericContainer, Wait } from 'testcontainers';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

const { nats } = gatewayDsl;

const timestamp = '2026-09-15T12:00:00.000Z';
const publishedConsumer = 'gateway-wallpaper-published-v1';

const publishedData = {
  wallpaperId: 'wlpr_nats_contract',
  contributorId: 'user_nats_contract',
  assetId: 'ast_nats_contract',
  firstSourceId: 'src_nats_contract',
  initialAnalysisSourceId: 'src_nats_contract',
};
const publishedEvent = (id: string) =>
  JSON.stringify({ eventId: id, eventType: 'wallpaper.published', timestamp, ...publishedData });

describe('NATS projection message budget auditing', drivingAdapterIntegrationTests, () => {
  const broker = nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  const acknowledged = () => broker.expectAcknowledged('WALLPAPER', publishedConsumer);
  const quarantine = (count = 1) => broker.readQuarantine(count);
  const publish = (payload: string) => broker.publish('wallpaper.published', payload);

  it('audits retained history once while preserving an existing stricter publisher limit', async () => {
    const connection = await broker.connection();
    const manager = await broker.manager();
    await manager.streams.update('WALLPAPER', { max_msg_size: 4096, metadata: { owner: 'test' } });
    await publish(publishedEvent('evt_existing_history'));
    const deleted = await publish(publishedEvent('evt_deleted_history'));
    await publish(publishedEvent('evt_existing_later_history'));
    await manager.streams.deleteMessage('WALLPAPER', deleted.seq);
    let historyReads = 0;
    const inspection = connection.subscribe('$JS.API.STREAM.MSG.GET.WALLPAPER', {
      callback: () => {
        historyReads++;
      },
    });
    await connection.flush();
    try {
      const first = await broker.startConsumer(nats.controlledProjection());
      await acknowledged();
      await connection.flush();
      expect(historyReads).toBe(2);
      const initialReads = historyReads;
      expect((await manager.streams.info('WALLPAPER')).config).toMatchObject({
        max_msg_size: 4096,
        metadata: { owner: 'test' },
      });
      await first.runtime.dispose();
      const second = await broker.startConsumer(nats.controlledProjection());
      expect(await second.isHealthy()).toBe(true);
      await connection.flush();
      expect(historyReads).toBe(initialReads);
    } finally {
      inspection.unsubscribe();
      await manager.streams.update('WALLPAPER', { max_msg_size: 64 * 1024 });
    }
  });

  it.each([
    { bytes: 64 * 1024, certificateVersion: undefined, accepted: true },
    { bytes: 64 * 1024, certificateVersion: 1, accepted: true },
    { bytes: 64 * 1024 + 1, certificateVersion: undefined, accepted: false },
    { bytes: 64 * 1024 + 1, certificateVersion: 1, accepted: false },
  ])(
    'audits the complete retained message budget: $bytes bytes, certificate $certificateVersion',
    async ({ bytes, certificateVersion, accepted }) => {
      const manager = await broker.manager();
      await manager.streams.update('WALLPAPER', { max_msg_size: -1, metadata: {} });
      const original = Buffer.alloc(8192, 0xff);
      const messageHeaders = headers();
      const headerOverhead = Buffer.byteLength('NATS/1.0\r\nX-Audit: \r\n\r\n');
      messageHeaders.set('X-Audit', 'x'.repeat(bytes - original.byteLength - headerOverhead));
      const published = await broker.publish('wallpaper.published', original, messageHeaders);
      const snapshot = await manager.streams.info('WALLPAPER');
      await manager.streams.update('WALLPAPER', {
        max_msg_size: 64 * 1024,
        metadata:
          certificateVersion === undefined
            ? {}
            : {
                'wallpaperdb.gateway.quarantine-budget': JSON.stringify({
                  version: certificateVersion,
                  created: snapshot.created,
                  maxMessageBytes: 64 * 1024,
                  auditedThrough: snapshot.state.last_seq,
                }),
              },
      });
      const project = nats.controlledProjection();
      if (accepted) {
        await broker.startConsumer(project);
        expect(await quarantine()).toMatchObject({
          data: { original: original.toString('base64') },
        });
        await acknowledged();
        expect(
          JSON.parse(
            (await manager.streams.info('WALLPAPER')).config.metadata?.[
              'wallpaperdb.gateway.quarantine-budget'
            ] ?? '{}'
          )
        ).toMatchObject({ version: 2 });
      } else {
        await expect(broker.startConsumer(project)).rejects.toMatchObject({
          _tag: 'NatsProjectionStartupError',
          cause: {
            _tag: 'MessageBudgetError',
            message: expect.stringContaining(`retains ${bytes} bytes`),
            diagnostic: {
              dependency: 'nats',
              operation: 'audit-retained-message',
              code: 'RETAINED_MESSAGE_TOO_LARGE',
              stream: 'WALLPAPER',
              sequence: published.seq,
              payloadBytes: original.byteLength,
              headerBytes: bytes - original.byteLength,
              actualBytes: bytes,
              limitBytes: 64 * 1024,
              remediation: expect.stringContaining('Export and resolve'),
            },
          },
        });
        expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
      }
      const retained = await manager.streams.getMessage('WALLPAPER', { seq: published.seq });
      expect(Buffer.from(retained.data).equals(original)).toBe(true);
      expect(retained.header.get('X-Audit')).toBe(messageHeaders.get('X-Audit'));
      expect(project.changes).toEqual([]);
    }
  );

  it('counts original header whitespace when auditing historical messages', async () => {
    const connection = await broker.connection();
    const manager = await broker.manager();
    await manager.streams.update('WALLPAPER', { max_msg_size: -1, metadata: {} });
    const original = Buffer.alloc(8192, 0xff);
    const headerPrefix = 'NATS/1.0\r\nX-Audit: ';
    const headerSuffix = 'x\r\n\r\n';
    const wireHeaders = Buffer.from(
      headerPrefix +
        ' '.repeat(65537 - original.byteLength - Buffer.byteLength(headerPrefix + headerSuffix)) +
        headerSuffix
    );
    const reply = createInbox();
    const stored = connection.subscribe(reply, { max: 1, timeout: 10_000 });
    let socket: ReturnType<typeof connect> | undefined;
    try {
      await connection.flush();
      const url = new URL(broker.url);
      socket = connect(Number(url.port), url.hostname);
      await once(socket, 'connect');
      socket.write(
        Buffer.concat([
          Buffer.from(
            `CONNECT {"verbose":false,"headers":true}\r\nHPUB wallpaper.published ${reply} ${wireHeaders.byteLength} 65537\r\n`
          ),
          wireHeaders,
          original,
          Buffer.from('\r\n'),
        ])
      );
      for await (const ack of stored) expect(ack.json()).toMatchObject({ stream: 'WALLPAPER' });
      expect((await manager.streams.info('WALLPAPER')).state.messages).toBe(1);
    } finally {
      stored.unsubscribe();
      socket?.destroy();
    }
    const snapshot = await manager.streams.update('WALLPAPER', { max_msg_size: 65536 });
    await expect(broker.startConsumer(nats.controlledProjection())).rejects.toMatchObject({
      _tag: 'NatsProjectionStartupError',
      cause: {
        _tag: 'MessageBudgetError',
        message: expect.stringContaining('retains 65537 bytes'),
      },
    });
    const retained = await manager.streams.getMessage('WALLPAPER', {
      seq: snapshot.state.last_seq,
    });
    expect(retained.header.get('X-Audit')).toBe('x');
    expect(Buffer.from(retained.data).equals(original)).toBe(true);
    const response = await connection.request(
      '$JS.API.STREAM.MSG.GET.WALLPAPER',
      JSON.stringify({ seq: snapshot.state.last_seq })
    );
    expect(
      Buffer.from(JSON.parse(response.string()).message.hdrs, 'base64').equals(wireHeaders)
    ).toBe(true);
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });

  it.each([false, true])(
    'preserves oversized historical messages and refuses startup (recreated stream: %s)',
    async (recreated) => {
      const manager = await broker.manager();
      const first = await broker.startConsumer(nats.controlledProjection());
      await first.runtime.dispose();
      const { config } = await manager.streams.info('WALLPAPER');
      if (recreated) {
        await manager.streams.delete('WALLPAPER');
        await manager.streams.add({ ...config, max_msg_size: -1 });
      } else {
        await manager.streams.update('WALLPAPER', { max_msg_size: -1, metadata: {} });
      }
      const original = Buffer.alloc(800000, 0xff);
      const published = await broker.publish('wallpaper.published', original);
      await manager.streams.update('WALLPAPER', { max_msg_size: 64 * 1024 });
      await expect(broker.startConsumer(nats.controlledProjection())).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: {
          _tag: 'MessageBudgetError',
          message: expect.stringContaining(`WALLPAPER sequence ${published.seq}`),
        },
      });
      expect(
        Buffer.from(
          (await manager.streams.getMessage('WALLPAPER', { seq: published.seq })).data
        ).equals(original)
      ).toBe(true);
      expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
    }
  );

  it('rejects a quarantine stream whose message limit cannot retain admitted originals', async () => {
    const manager = await broker.manager();
    const first = await broker.startConsumer(nats.controlledProjection());
    await first.runtime.dispose();
    await manager.streams.update('GATEWAY_QUARANTINE', { max_msg_size: 64 * 1024 });
    try {
      await expect(broker.startConsumer(nats.controlledProjection())).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: {
          _tag: 'MessageBudgetError',
          message: expect.stringContaining('GATEWAY_QUARANTINE'),
          diagnostic: {
            dependency: 'nats',
            operation: 'check-quarantine-message-budget',
            code: 'QUARANTINE_MESSAGE_LIMIT_TOO_SMALL',
            stream: 'GATEWAY_QUARANTINE',
            actualBytes: 64 * 1024,
            minimumBytes: 256 * 1024,
            remediation: expect.stringContaining('max_msg_size'),
          },
        },
      });
    } finally {
      await manager.streams.update('GATEWAY_QUARANTINE', { max_msg_size: 256 * 1024 });
    }
  });

  it('rejects a broker payload limit that leaves insufficient quarantine capacity', async () => {
    const smallBroker = await new GenericContainer('nats:2.10-alpine')
      .withCopyContentToContainer([
        {
          content: 'port:4222\nhttp_port:8222\nmax_payload:131072\njetstream {}\n',
          target: '/tmp/nats.conf',
        },
      ])
      .withCommand(['-c', '/tmp/nats.conf'])
      .withExposedPorts(4222, 8222)
      .withWaitStrategy(Wait.forHttp('/healthz', 8222).forStatusCode(200))
      .start();
    try {
      await expect(
        broker.startConsumer(nats.controlledProjection(), {
          url: `nats://127.0.0.1:${smallBroker.getMappedPort(4222)}`,
        })
      ).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: {
          _tag: 'MessageBudgetError',
          message: expect.stringContaining('max_payload'),
          diagnostic: {
            dependency: 'nats',
            operation: 'check-broker-payload-limit',
            code: 'BROKER_PAYLOAD_TOO_SMALL',
            actualBytes: 128 * 1024,
            minimumBytes: 256 * 1024,
            remediation: expect.stringContaining('max_payload'),
          },
        },
      });
    } finally {
      await smallBroker.stop();
    }
  });
});
