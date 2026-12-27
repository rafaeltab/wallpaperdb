import { once } from 'node:events';
import { connect } from 'node:net';
import { metrics } from '@opentelemetry/api';
import { Deferred, Effect, Layer } from 'effect';
import { DiscardPolicy, headers, StorageType } from 'nats';
import { JsMsgImpl } from 'nats/lib/jetstream/jsmsg.js';
import { GenericContainer, Wait } from 'testcontainers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ProjectCatalogue,
  type ProjectionChange,
  type ProjectionOutcome,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionWrite,
  projectionLayer,
} from '../src/capabilities/projection/index.js';
import { buildAssetColorsMeasured, buildBinaryCloudEventHeaders } from './dsl/domain/events.js';
import { natsDsl } from './dsl/nats.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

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

describe('NATS projection adapter contract', drivingAdapterIntegrationTests, () => {
  const broker = natsDsl.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  const acknowledged = () => broker.expectAcknowledged('WALLPAPER', publishedConsumer);
  const quarantine = (count = 1) => broker.readQuarantine(count);
  const publish = (payload: string) => broker.publish('wallpaper.published', payload);

  it.each([10000, 0])(
    'retains monochromatic coverage %i and duplicate occurrence identity through projection',
    async (coverage) => {
      class Store implements ProjectionStore {
        readonly changes: ProjectionChange[] = [];
        readonly occurrences = new Set<string>();
        apply(mutation: ProjectionChange): Effect.Effect<ProjectionWrite> {
          return Effect.sync(() => {
            this.changes.push(mutation);
            const identity = JSON.stringify([mutation.occurrence.source, mutation.occurrence.id]);
            if (this.occurrences.has(identity)) return { _tag: 'Unchanged' };
            this.occurrences.add(identity);
            return { _tag: 'Applied' };
          });
        }
      }
      const store = new Store();
      const project = await Effect.runPromise(
        ProjectCatalogue.pipe(
          Effect.provide(projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, store))))
        )
      );
      await broker.startConsumer(project);
      const measured = buildAssetColorsMeasured('duplicate-asset', 'duplicate-source', {
        occurredAt: timestamp,
      });
      const change = {
        ...measured,
        descriptor: {
          ...measured.descriptor,
          named: {
            ...measured.descriptor.named,
            monochromatic: { coverage, quality: 1 },
          },
        },
      };
      const payload = JSON.stringify({
        specversion: '1.0',
        source: change.occurrence.source,
        id: change.occurrence.id,
        type: 'wallpaper.colors.extracted',
        time: timestamp,
        datacontenttype: 'application/json',
        data: {
          schemaVersion: 2,
          assetId: change.assetId,
          sourceId: change.sourceId,
          provenance: change.provenance,
          measurements: change.descriptor,
        },
      });
      await broker.publish('wallpaper.colors.extracted', payload);
      await broker.publish('wallpaper.colors.extracted', payload);
      await expect.poll(() => store.changes.length, { timeout: 10000 }).toBe(2);
      await broker.expectAcknowledged('WALLPAPER', 'gateway-wallpaper-colors-extracted-v1');
      expect(store.occurrences.size).toBe(1);
      expect(store.changes).toEqual(Array(2).fill(change));
      const manager = await broker.manager();
      const retained = await manager.streams.getMessage('WALLPAPER', {
        last_by_subj: 'wallpaper.colors.extracted',
      });
      expect(new TextDecoder().decode(retained.data)).toBe(payload);
    }
  );

  it('continues acknowledging subsequent deliveries when metric recording fails', async () => {
    const project = natsDsl.controlledProjection();
    const { adapter } = await broker.startConsumer(project);
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('Metrics unavailable');
      },
    });
    try {
      await publish(publishedEvent('metrics-first'));
      await acknowledged();
      await publish(publishedEvent('metrics-second'));
      await acknowledged();
      expect(project.changes).toHaveLength(2);
      expect(await Effect.runPromise(adapter.check())).toBe(true);
    } finally {
      metrics.disable();
    }
  });

  it('owns connection lifecycle and recovers existing durable subscriptions on restart', async () => {
    const { runtime, adapter } = await broker.startConsumer(natsDsl.controlledProjection());
    expect(await Effect.runPromise(adapter.check())).toBe(true);
    await runtime.dispose();
    expect(await Effect.runPromise(adapter.check())).toBe(false);

    const manager = await broker.manager();
    await manager.consumers.update('WALLPAPER', publishedConsumer, { max_ack_pending: 1 });
    const restarted = await broker.startConsumer(natsDsl.controlledProjection());
    expect(await Effect.runPromise(restarted.adapter.check())).toBe(true);
    expect(
      (await manager.consumers.info('WALLPAPER', publishedConsumer)).config.max_ack_pending
    ).toBe(1000);
  });

  it('closes the broker socket within the shutdown deadline when drain cannot receive replies', async () => {
    const proxy = await natsDsl.proxy(broker.url);
    try {
      const { runtime, adapter } = await broker.startConsumer(natsDsl.controlledProjection(), {
        url: proxy.url,
        shutdownTimeoutMs: 30,
      });
      expect(proxy.connections).toBe(1);
      proxy.stallReplies();
      const started = performance.now();
      await runtime.dispose();
      expect(performance.now() - started).toBeLessThan(1000);
      expect(await Effect.runPromise(adapter.check())).toBe(false);
      await expect.poll(() => proxy.connections, { timeout: 1000 }).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it('reports a terminated subscription as unhealthy and retains its work for a replacement consumer', async () => {
    const connection = await broker.connection();
    const rejection = connection.subscribe(
      `$JS.API.CONSUMER.MSG.NEXT.WALLPAPER.${publishedConsumer}`,
      {
        callback: (error, message) => {
          if (!error) message.respond(undefined, { headers: headers(400, 'Bad Request') });
        },
      }
    );
    await connection.flush();
    const project = natsDsl.controlledProjection();
    try {
      const { runtime, adapter } = await broker.startConsumer(project);
      await expect
        .poll(() => Effect.runPromise(adapter.check()), { timeout: 10000, interval: 20 })
        .toBe(false);
      await publish(publishedEvent('evt_terminated_subscription'));
      expect(project.changes).toEqual([]);
      await runtime.dispose();
      rejection.unsubscribe();
      await connection.flush();
      const restarted = await broker.startConsumer(project);
      await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(1);
      await acknowledged();
      expect(project.changes[0]?.occurrence.id).toBe('evt_terminated_subscription');
      expect(await Effect.runPromise(restarted.adapter.check())).toBe(true);
    } finally {
      rejection.unsubscribe();
    }
  });

  it('allows an active delivery to finish before releasing the broker connection', async () => {
    const project = natsDsl.controlledProjection();
    const release = Effect.runSync(Deferred.make<void>());
    project.nextEffect = Deferred.await(release).pipe(
      Effect.as({ _tag: 'Completed' } satisfies ProjectionOutcome)
    );
    const { runtime, adapter } = await broker.startConsumer(project);
    await publish(publishedEvent('evt_drain'));
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(1);
    const stopped = runtime.dispose();
    await expect
      .poll(() => Effect.runPromise(adapter.check()), { timeout: 10000, interval: 20 })
      .toBe(false);
    await Effect.runPromise(Deferred.succeed(release, undefined));
    await stopped;
    await acknowledged();
  });

  it('bounds shutdown of blocked delivery and leaves unfinished work available for redelivery', async () => {
    const project = natsDsl.controlledProjection();
    let interrupted = false;
    project.nextEffect = Effect.never.pipe(
      Effect.onInterrupt(() =>
        Effect.sync(() => {
          interrupted = true;
        })
      )
    );
    const { runtime, adapter } = await broker.startConsumer(project, { shutdownTimeoutMs: 30 });
    await publish(publishedEvent('evt_interrupted'));
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(1);
    await runtime.dispose();
    expect(interrupted).toBe(true);
    expect(await Effect.runPromise(adapter.check())).toBe(false);
    const manager = await broker.manager();
    expect((await manager.consumers.info('WALLPAPER', publishedConsumer)).num_ack_pending).toBe(1);
    await broker.startConsumer(project);
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_interrupted',
      'evt_interrupted',
    ]);
  });

  it('acknowledges completed and intentionally ignored deliveries after the port finishes', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Completed' }, { _tag: 'Ignored' }];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_completed'));
    await publish(publishedEvent('evt_ignored'));
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_completed',
      'evt_ignored',
    ]);
    const manager = await broker.manager();
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });

  it('retries transient application outcomes without changing event identity', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [
      new ProjectionUnavailable({ cause: new Error('store unavailable') }),
      { _tag: 'Completed' },
    ];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_retry'));
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_retry',
      'evt_retry',
    ]);
  });

  it('quarantines exhausted retries durably before acknowledging', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = Array.from(
      { length: 4 },
      () => new ProjectionUnavailable({ cause: new Error('store unavailable') })
    );
    await broker.startConsumer(project);
    const original = publishedEvent('evt_exhausted');
    await publish(original);
    const quarantined = await quarantine();
    expect(quarantined).toMatchObject({
      specversion: '1.0',
      type: 'gateway.projection.quarantined',
      data: {
        subject: 'wallpaper.published',
        original: Buffer.from(original).toString('base64'),
        consumer: publishedConsumer,
        outcome: 'Exhausted',
      },
    });
    expect(project.changes).toHaveLength(4);
    await acknowledged();
  });

  it('quarantines structurally invalid input without calling the application', async () => {
    const project = natsDsl.controlledProjection();
    await broker.startConsumer(project);
    await publish('{invalid json');
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Invalid' } });
    expect(project.changes).toEqual([]);
    await acknowledged();
  });

  it('retains the complete binary envelope for quarantined event replay', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    const original = publishedEvent('evt_binary_quarantine');
    const metadata = buildBinaryCloudEventHeaders({
      id: 'evt_binary_quarantine',
      type: 'wallpaper.published',
      source: 'https://wallpaperdb/wallpaper',
      time: timestamp,
      extra: {
        'ce-correlationid': 'upload-workflow',
        'ce-causationid': 'upload-command',
        'ce-causationsource': 'https://wallpaperdb/web',
        traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      },
    });
    metadata.append('ce-custom', 'first');
    metadata.append('ce-custom', 'second');
    await broker.publish('wallpaper.published', original, metadata);
    const retained = await quarantine();
    expect(retained).toMatchObject({
      causationid: 'evt_binary_quarantine',
      causationsource: 'https://wallpaperdb/wallpaper',
      data: {
        original: Buffer.from(original).toString('base64'),
        originalHeaders: Buffer.from(metadata.toString()).toString('base64'),
        outcome: 'Rejected',
      },
    });
    expect(project.changes[0]?.occurrence.source).toBe('https://wallpaperdb/wallpaper');
    await acknowledged();
  });

  it('quarantines a full-size binary header envelope without JSON expansion exhausting its budget', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    const original = publishedEvent('evt_binary_budget');
    const metadata = buildBinaryCloudEventHeaders({
      id: 'evt_binary_budget',
      type: 'wallpaper.published',
      source: 'https://wallpaperdb/wallpaper',
      time: timestamp,
      extra: { 'ce-correlationid': 'x' },
    });
    const remaining =
      64 * 1024 - Buffer.byteLength(original) - Buffer.byteLength(metadata.toString());
    metadata.set('ce-correlationid', '\u0001'.repeat(remaining + 1));
    expect(Buffer.byteLength(original) + Buffer.byteLength(metadata.toString())).toBe(64 * 1024);
    await broker.publish('wallpaper.published', original, metadata);
    expect(await quarantine()).toMatchObject({
      data: {
        original: Buffer.from(original).toString('base64'),
        originalHeaders: Buffer.from(metadata.toString()).toString('base64'),
      },
    });
    await acknowledged();
  });

  it('reserves quarantine capacity for the largest admitted arbitrary payload', async () => {
    const project = natsDsl.controlledProjection();
    await broker.startConsumer(project);
    const original = Buffer.alloc(64 * 1024, 0xff);
    await broker.publish('wallpaper.published', original);
    expect((await quarantine()).data.original).toBe(original.toString('base64'));
    await acknowledged();
    expect(project.changes).toEqual([]);
    await expect(
      broker.publish('wallpaper.published', Buffer.alloc(64 * 1024 + 1, 0xff))
    ).rejects.toThrow(/message size exceeds maximum/i);
    await expect(
      broker.publish('profile.created', Buffer.alloc(64 * 1024 + 1, 0xff))
    ).rejects.toThrow(/message size exceeds maximum/i);
  });

  it('retains large event identities alongside the largest admitted event', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    const event = {
      specversion: '1.0',
      id: 'evt_large_metadata',
      source: 'wallpaperdb/test',
      type: 'wallpaper.published',
      time: timestamp,
      correlationid: '',
      data: publishedData,
    };
    event.correlationid = 'x'.repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(event)));
    const original = JSON.stringify(event);
    expect(Buffer.byteLength(original)).toBe(64 * 1024);
    await publish(original);
    expect(await quarantine()).toMatchObject({
      causationid: event.id,
      correlationid: event.correlationid,
      data: { original: Buffer.from(original).toString('base64'), outcome: 'Rejected' },
    });
    await acknowledged();
  });

  it('quarantines malformed UTF-8 without expanding invalid event metadata', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    const marker = '_invalid_utf8_';
    const event = Buffer.from(
      JSON.stringify({
        specversion: '1.0',
        id: 'evt_invalid_utf8',
        source: 'wallpaperdb/test',
        type: 'wallpaper.published',
        time: timestamp,
        correlationid: marker,
        data: publishedData,
      })
    );
    const position = event.indexOf(marker);
    const prefix = event.subarray(0, position);
    const suffix = event.subarray(position + marker.length);
    const original = Buffer.concat([
      prefix,
      Buffer.alloc(64 * 1024 - prefix.length - suffix.length, 0xff),
      suffix,
    ]);
    await broker.publish('wallpaper.published', original);
    expect(await quarantine()).toMatchObject({
      data: { original: original.toString('base64'), outcome: 'Invalid' },
    });
    expect(project.changes).toEqual([]);
    await acknowledged();
  });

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
      const first = await broker.startConsumer(natsDsl.controlledProjection());
      await acknowledged();
      await connection.flush();
      expect(historyReads).toBe(2);
      const initialReads = historyReads;
      expect((await manager.streams.info('WALLPAPER')).config).toMatchObject({
        max_msg_size: 4096,
        metadata: { owner: 'test' },
      });
      await first.runtime.dispose();
      const second = await broker.startConsumer(natsDsl.controlledProjection());
      expect(await Effect.runPromise(second.adapter.check())).toBe(true);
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
      const project = natsDsl.controlledProjection();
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
    const url = new URL(broker.url);
    const socket = connect(Number(url.port), url.hostname);
    try {
      await once(socket, 'connect');
      socket.write(
        Buffer.concat([
          Buffer.from(
            `CONNECT {"verbose":false,"headers":true}\r\nHPUB wallpaper.published ${wireHeaders.byteLength} 65537\r\n`
          ),
          wireHeaders,
          original,
          Buffer.from('\r\n'),
        ])
      );
      await expect
        .poll(async () => (await manager.streams.info('WALLPAPER')).state.messages)
        .toBe(1);
    } finally {
      socket.destroy();
    }
    const snapshot = await manager.streams.update('WALLPAPER', { max_msg_size: 65536 });
    await expect(broker.startConsumer(natsDsl.controlledProjection())).rejects.toMatchObject({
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
    const reply = await connection.request(
      '$JS.API.STREAM.MSG.GET.WALLPAPER',
      JSON.stringify({ seq: snapshot.state.last_seq })
    );
    expect(Buffer.from(JSON.parse(reply.string()).message.hdrs, 'base64').equals(wireHeaders)).toBe(
      true
    );
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });

  it.each([false, true])(
    'preserves oversized historical messages and refuses startup (recreated stream: %s)',
    async (recreated) => {
      const manager = await broker.manager();
      const first = await broker.startConsumer(natsDsl.controlledProjection());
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
      await expect(broker.startConsumer(natsDsl.controlledProjection())).rejects.toMatchObject({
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
    const first = await broker.startConsumer(natsDsl.controlledProjection());
    await first.runtime.dispose();
    await manager.streams.update('GATEWAY_QUARANTINE', { max_msg_size: 64 * 1024 });
    try {
      await expect(broker.startConsumer(natsDsl.controlledProjection())).rejects.toMatchObject({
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
        broker.startConsumer(natsDsl.controlledProjection(), {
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

  it.each(['{different invalid json', '{invalid json'])(
    'preserves and confirms a new quarantine occurrence after recreating its source stream: %s',
    async (replacement) => {
      const manager = await broker.manager();
      const { config } = await manager.streams.info('WALLPAPER');
      await manager.streams.delete('WALLPAPER');
      await manager.streams.add(config);
      const first = await broker.startConsumer(natsDsl.controlledProjection());
      await publish('{invalid json');
      const original = await quarantine();
      await acknowledged();
      await first.runtime.dispose();

      await manager.streams.delete('WALLPAPER');
      await manager.streams.add(config);
      // Suppress the old one-way ACK if used, and fail the first confirmed ACK to force redelivery.
      const unconfirmedAck = vi.spyOn(JsMsgImpl.prototype, 'ack').mockImplementation(() => {});
      const interruptedConfirmation = vi
        .spyOn(JsMsgImpl.prototype, 'ackAck')
        .mockRejectedValueOnce(new Error('missing ACK'));
      try {
        await broker.startConsumer(natsDsl.controlledProjection());
        await manager.consumers.update('WALLPAPER', publishedConsumer, {
          ack_wait: 2_000_000_000,
        });
        await publish(replacement);
        const recreated = await quarantine(2);
        await acknowledged();
        expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(2);
        expect(recreated.id).not.toBe(original.id);
        expect(recreated.data.original).toBe(Buffer.from(replacement).toString('base64'));
      } finally {
        unconfirmedAck.mockRestore();
        interruptedConfirmation.mockRestore();
      }
    }
  );

  it('reuses the quarantine occurrence when a recreated consumer replays retained input', async () => {
    const first = await broker.startConsumer(natsDsl.controlledProjection());
    await publish('{invalid json');
    const original = await quarantine();
    await acknowledged();
    await first.runtime.dispose();

    const manager = await broker.manager();
    await manager.consumers.delete('WALLPAPER', publishedConsumer);
    await broker.startConsumer(natsDsl.controlledProjection());
    await acknowledged();
    expect(await quarantine()).toEqual(original);
  });

  it('quarantines permanent application rejections without retrying', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_rejected'));
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Rejected' } });
    expect(project.changes).toHaveLength(1);
    await acknowledged();
  });

  it('retains structured occurrence metadata and original bytes when projection rejects a precise event', async () => {
    const project = natsDsl.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    const original = JSON.stringify(
      {
        specversion: '1.0',
        source: '/contexts/wallpaper',
        id: 'precise-rejected-publication',
        type: 'wallpaper.published',
        time: '2026-09-15T14:00:00.123100+02:00',
        correlationid: 'upload-workflow',
        causationid: 'upload-command',
        causationsource: '/contexts/web',
        data: publishedData,
      },
      null,
      2
    );
    await publish(original);
    expect(await quarantine()).toMatchObject({
      causationid: 'precise-rejected-publication',
      causationsource: '/contexts/wallpaper',
      correlationid: 'upload-workflow',
      data: { original: Buffer.from(original).toString('base64'), outcome: 'Rejected' },
    });
    expect(project.changes).toHaveLength(1);
    expect(project.changes[0]?.occurrence).toEqual({
      source: '/contexts/wallpaper',
      id: 'precise-rejected-publication',
      occurredAt: '2026-09-15T12:00:00.1231Z',
    });
    await acknowledged();
  });

  it('keeps responsibility with the broker when an unexpected defect occurs', async () => {
    const project = natsDsl.controlledProjection();
    project.defectNext = true;
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_defect'));
    await expect.poll(() => project.changes.length, { timeout: 10000, interval: 20 }).toBe(2);
    await acknowledged();
  });

  it('retries an unavailable quarantine and only acknowledges after its durable recovery', async () => {
    const project = natsDsl.controlledProjection();
    await broker.startConsumer(project);
    const manager = await broker.manager();
    await manager.streams.delete('GATEWAY_QUARANTINE');
    await publish('{invalid json');
    await expect
      .poll(
        async () => (await manager.consumers.info('WALLPAPER', publishedConsumer)).num_redelivered,
        { timeout: 10000, interval: 20 }
      )
      .toBeGreaterThan(0);
    await manager.streams.add({
      name: 'GATEWAY_QUARANTINE',
      subjects: ['gateway.quarantine'],
      storage: StorageType.File,
      discard: DiscardPolicy.New,
    });
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Invalid' } });
    await acknowledged();
  });

  it('closes partially started consumers when a required stream is missing', async () => {
    const manager = await broker.manager();
    await manager.streams.delete('PROFILE');
    try {
      await expect(broker.startConsumer(natsDsl.controlledProjection())).rejects.toMatchObject({
        _tag: 'NatsProjectionStartupError',
        cause: {
          _tag: 'MessageBudgetError',
          diagnostic: {
            dependency: 'nats',
            operation: 'inspect-message-budget',
            code: 'NATS_REQUEST_FAILED',
            stream: 'PROFILE',
            statusCode: 404,
          },
        },
      });
    } finally {
      await manager.streams.add({ name: 'PROFILE', subjects: ['profile.>'] });
    }
  });

  it('fails startup with a typed error when the broker is unreachable', async () => {
    await expect(
      broker.startConsumer(natsDsl.controlledProjection(), { url: 'nats://127.0.0.1:1' })
    ).rejects.toMatchObject({
      _tag: 'NatsProjectionStartupError',
      cause: {
        _tag: 'BrokerError',
        diagnostic: {
          dependency: 'nats',
          operation: 'connect',
          code: 'CONNECTION_REFUSED',
        },
      },
    });
  });
});
