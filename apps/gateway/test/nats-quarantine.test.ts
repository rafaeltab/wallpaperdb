import { DiscardPolicy, StorageType } from 'nats';
import { JsMsgImpl } from 'nats/lib/jetstream/jsmsg.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { buildBinaryCloudEventHeaders } from './dsl/domain/events.js';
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

describe('NATS projection quarantine contract', drivingAdapterIntegrationTests, () => {
  const broker = nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  const acknowledged = () => broker.expectAcknowledged('WALLPAPER', publishedConsumer);
  const quarantine = (count = 1) => broker.readQuarantine(count);
  const publish = (payload: string) => broker.publish('wallpaper.published', payload);

  it('quarantines exhausted retries durably before acknowledging', async () => {
    const project = nats.controlledProjection();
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
    const project = nats.controlledProjection();
    await broker.startConsumer(project);
    await publish('{invalid json');
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Invalid' } });
    expect(project.changes).toEqual([]);
    await acknowledged();
  });

  it('retains the complete binary envelope for quarantined event replay', async () => {
    const project = nats.controlledProjection();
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
    const project = nats.controlledProjection();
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
    const project = nats.controlledProjection();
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
    const project = nats.controlledProjection();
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
    const project = nats.controlledProjection();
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

  it.each(['{different invalid json', '{invalid json'])(
    'preserves and confirms a new quarantine occurrence after recreating its source stream: %s',
    async (replacement) => {
      const manager = await broker.manager();
      const { config } = await manager.streams.info('WALLPAPER');
      await manager.streams.delete('WALLPAPER');
      await manager.streams.add(config);
      const first = await broker.startConsumer(nats.controlledProjection());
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
        await broker.startConsumer(nats.controlledProjection());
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
    const first = await broker.startConsumer(nats.controlledProjection());
    await publish('{invalid json');
    const original = await quarantine();
    await acknowledged();
    await first.runtime.dispose();

    const manager = await broker.manager();
    await manager.consumers.delete('WALLPAPER', publishedConsumer);
    await broker.startConsumer(nats.controlledProjection());
    await acknowledged();
    expect(await quarantine()).toEqual(original);
  });

  it('quarantines permanent application rejections without retrying', async () => {
    const project = nats.controlledProjection();
    project.outcomes = [{ _tag: 'Rejected', reason: 'invalid-projection' }];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_rejected'));
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Rejected' } });
    expect(project.changes).toHaveLength(1);
    await acknowledged();
  });

  it('retains structured occurrence metadata and original bytes when projection rejects a precise event', async () => {
    const project = nats.controlledProjection();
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

  it('retries an unavailable quarantine and only acknowledges after its durable recovery', async () => {
    const project = nats.controlledProjection();
    await broker.startConsumer(project);
    const manager = await broker.manager();
    await manager.streams.delete('GATEWAY_QUARANTINE');
    await publish('{invalid json');
    // Returning the event a second time means that the redelivery failed too.
    await broker.signals.waitForCount('Returned', 'WALLPAPER', publishedConsumer, 2);
    const { num_redelivered } = await manager.consumers.info('WALLPAPER', publishedConsumer);
    expect(num_redelivered).toBeGreaterThan(0);
    await manager.streams.add({
      name: 'GATEWAY_QUARANTINE',
      subjects: ['gateway.quarantine'],
      storage: StorageType.File,
      discard: DiscardPolicy.New,
    });
    expect(await quarantine()).toMatchObject({ data: { outcome: 'Invalid' } });
    await acknowledged();
  });
});
