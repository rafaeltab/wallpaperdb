import { metrics } from '@opentelemetry/api';
import { headers } from 'nats';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ProjectionUnavailable } from '../src/capabilities/projection/index.js';
import { buildAssetColorsMeasured } from './dsl/domain/events.js';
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

describe('NATS projection adapter contract', drivingAdapterIntegrationTests, () => {
  const broker = nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  const acknowledged = () => broker.expectAcknowledged('WALLPAPER', publishedConsumer);
  const publish = (payload: string) => broker.publish('wallpaper.published', payload);

  it.each([10000, 0])(
    'retains monochromatic coverage %i and duplicate occurrence identity through projection',
    async (coverage) => {
      const { project, changes, occurrences } = await nats.projectOccurrences();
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
      const consumer = 'gateway-wallpaper-colors-extracted-v1';
      await broker.signals.waitForCount('Acknowledged', 'WALLPAPER', consumer, 2);
      await broker.expectAcknowledged('WALLPAPER', consumer);
      expect(occurrences.size).toBe(1);
      expect(changes).toEqual(Array(2).fill(change));
      const manager = await broker.manager();
      const retained = await manager.streams.getMessage('WALLPAPER', {
        last_by_subj: 'wallpaper.colors.extracted',
      });
      expect(new TextDecoder().decode(retained.data)).toBe(payload);
    }
  );

  it('continues acknowledging subsequent deliveries when metric recording fails', async () => {
    const project = nats.controlledProjection();
    const { isHealthy } = await broker.startConsumer(project);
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
      expect(await isHealthy()).toBe(true);
    } finally {
      metrics.disable();
    }
  });

  it('owns connection lifecycle and recovers existing durable subscriptions on restart', async () => {
    const { runtime, isHealthy } = await broker.startConsumer(nats.controlledProjection());
    expect(await isHealthy()).toBe(true);
    await runtime.dispose();
    expect(await isHealthy()).toBe(false);

    const manager = await broker.manager();
    await manager.consumers.update('WALLPAPER', publishedConsumer, { max_ack_pending: 1 });
    const restarted = await broker.startConsumer(nats.controlledProjection());
    expect(await restarted.isHealthy()).toBe(true);
    expect(
      (await manager.consumers.info('WALLPAPER', publishedConsumer)).config.max_ack_pending
    ).toBe(1000);
  });

  it('closes the broker socket within the shutdown deadline when drain cannot receive replies', async () => {
    const proxy = await nats.proxy(broker.url);
    try {
      const { runtime, isHealthy } = await broker.startConsumer(nats.controlledProjection(), {
        url: proxy.url,
        shutdownTimeoutMs: 30,
      });
      expect(proxy.connections.value).toBe(1);
      proxy.stallReplies();
      const started = performance.now();
      await runtime.dispose();
      expect(performance.now() - started).toBeLessThan(1000);
      expect(await isHealthy()).toBe(false);
      await proxy.connections.waitFor(0, 1000);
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
    const project = nats.controlledProjection();
    try {
      const { runtime, isHealthy } = await broker.startConsumer(project);
      await expect.poll(isHealthy, { timeout: 10000, interval: 20 }).toBe(false);
      await publish(publishedEvent('evt_terminated_subscription'));
      expect(project.changes).toEqual([]);
      await runtime.dispose();
      rejection.unsubscribe();
      await connection.flush();
      const restarted = await broker.startConsumer(project);
      await project.waitForChanges(1);
      await acknowledged();
      expect(project.changes[0]?.occurrence.id).toBe('evt_terminated_subscription');
      expect(await restarted.isHealthy()).toBe(true);
    } finally {
      rejection.unsubscribe();
    }
  });

  it('allows an active delivery to finish before releasing the broker connection', async () => {
    const project = nats.controlledProjection();
    const release = project.holdNext();
    const { runtime, isHealthy } = await broker.startConsumer(project);
    await publish(publishedEvent('evt_drain'));
    await project.waitForChanges(1);
    const stopped = runtime.dispose();
    expect(await isHealthy()).toBe(false);
    release();
    await stopped;
    await acknowledged();
  });

  it('bounds shutdown of blocked delivery and leaves unfinished work available for redelivery', async () => {
    const project = nats.controlledProjection();
    project.holdNext();
    const { runtime, isHealthy } = await broker.startConsumer(project, { shutdownTimeoutMs: 30 });
    await publish(publishedEvent('evt_interrupted'));
    await project.waitForChanges(1);
    await runtime.dispose();
    expect(project.interrupted).toHaveLength(1);
    expect(await isHealthy()).toBe(false);
    const manager = await broker.manager();
    expect((await manager.consumers.info('WALLPAPER', publishedConsumer)).num_ack_pending).toBe(1);
    await broker.startConsumer(project);
    await project.waitForChanges(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_interrupted',
      'evt_interrupted',
    ]);
  });

  it('acknowledges completed and intentionally ignored deliveries after the port finishes', async () => {
    const project = nats.controlledProjection();
    project.outcomes = [{ _tag: 'Completed' }, { _tag: 'Ignored' }];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_completed'));
    await publish(publishedEvent('evt_ignored'));
    await project.waitForChanges(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_completed',
      'evt_ignored',
    ]);
    const manager = await broker.manager();
    expect((await manager.streams.info('GATEWAY_QUARANTINE')).state.messages).toBe(0);
  });

  it('retries transient application outcomes without changing event identity', async () => {
    const project = nats.controlledProjection();
    project.outcomes = [
      new ProjectionUnavailable({ cause: new Error('store unavailable') }),
      { _tag: 'Completed' },
    ];
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_retry'));
    await project.waitForChanges(2);
    await acknowledged();
    expect(project.changes.map((change) => change.occurrence.id)).toEqual([
      'evt_retry',
      'evt_retry',
    ]);
  });

  it('keeps responsibility with the broker when an unexpected defect occurs', async () => {
    const project = nats.controlledProjection();
    project.defectNext = true;
    await broker.startConsumer(project);
    await publish(publishedEvent('evt_defect'));
    await project.waitForChanges(2);
    await acknowledged();
    const handled = project.changes.map(({ occurrence }) => occurrence.id);
    expect(handled).toEqual(['evt_defect', 'evt_defect']);
  });

  it('closes partially started consumers when a required stream is missing', async () => {
    const manager = await broker.manager();
    await manager.streams.delete('PROFILE');
    try {
      await expect(broker.startConsumer(nats.controlledProjection())).rejects.toMatchObject({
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
      broker.startConsumer(nats.controlledProjection(), { url: 'nats://127.0.0.1:1' })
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
