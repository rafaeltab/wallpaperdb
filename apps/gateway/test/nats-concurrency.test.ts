import { Deferred, Effect } from 'effect';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionOutcome } from '../src/capabilities/projection/index.js';
import { buildAssetColorsMeasured, buildCloudEvent } from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterIntegrationTests } from './tags.js';

const timestamp = '2026-09-15T12:00:00.000Z';
const publishedConsumer = 'gateway-wallpaper-published-v1';
/** Deliveries of `wallpaper.published` that one instance handles at the same time. */
const concurrency = 64;

const publishedEvent = (id: string) =>
  JSON.stringify({
    eventId: id,
    eventType: 'wallpaper.published',
    timestamp,
    wallpaperId: 'wlpr_nats_contract',
    contributorId: 'user_nats_contract',
    assetId: 'ast_nats_contract',
    firstSourceId: 'src_nats_contract',
    initialAnalysisSourceId: 'src_nats_contract',
  });

function colorsEvent(id: string): string {
  const change = buildAssetColorsMeasured(`asset-${id}`, `source-${id}`);
  return JSON.stringify(
    buildCloudEvent({
      source: change.occurrence.source,
      id: change.occurrence.id,
      type: 'wallpaper.colors.extracted',
      time: timestamp,
      data: {
        schemaVersion: 2,
        assetId: change.assetId,
        sourceId: change.sourceId,
        revision: change.revision,
        provenance: change.provenance,
        measurements: change.descriptor,
      },
    })
  );
}

const deletedEvent = (id: string) =>
  JSON.stringify(
    buildCloudEvent({
      source: 'https://wallpaperdb/wallpaper',
      id,
      type: 'wallpaper.deleted',
      time: timestamp,
      data: { wallpaperId: `wallpaper-${id}`, assetId: `asset-${id}`, version: 2 },
    })
  );

describe('Concurrent NATS deliveries', drivingAdapterIntegrationTests, () => {
  const broker = gatewayDsl.nats.broker();
  beforeAll(() => broker.setup());
  afterAll(() => broker.destroy());
  afterEach(() => broker.resetStreams());

  const publish = (payload: string) => broker.publish('wallpaper.published', payload);
  const pending = () => broker.consumerPending('WALLPAPER', publishedConsumer);
  const acknowledged = () => broker.expectAcknowledged('WALLPAPER', publishedConsumer);

  it('bounds the deliveries a blocked replica holds and leaves the rest to other replicas', async () => {
    const blocked = gatewayDsl.nats.controlledProjection();
    const project = gatewayDsl.nats.controlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const ids = Array.from({ length: 200 }, (_, index) => `evt_parallel_${index}`);
    try {
      await broker.startConsumer(blocked);
      await Promise.all(ids.map((id) => publish(publishedEvent(id))));
      await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
      const held = await pending();
      expect(held.unacknowledged).toBeLessThanOrEqual(concurrency + 2);
      await broker.startConsumer(project);
      await expect.poll(pending, { timeout: 10000 }).toEqual({ ...held, waiting: 0 });
      expect(project.changes).toHaveLength(200 - held.unacknowledged);
      expect(blocked.changes).toHaveLength(concurrency);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    }
    await acknowledged();
    const completed = [...blocked.changes, ...project.changes].map(
      ({ occurrence }) => occurrence.id
    );
    expect(completed.sort()).toEqual([...ids].sort());
  });

  it('keeps renewing the acknowledgement deadline of a delivery until it completes', async () => {
    const project = gatewayDsl.nats.controlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    project.everyEffect = Deferred.await(release);
    const signals: string[] = [];
    const connection = await broker.connection();
    const subscription = connection.subscribe('$JS.ACK.WALLPAPER.>', {
      callback: (_error, message) => signals.push(message.string()),
    });
    const renewals = () => signals.filter((signal) => signal === '+WPI').length;
    try {
      await broker.startConsumer(project, { inProgressIntervalMs: 20 });
      await publish(publishedEvent('evt_slow'));
      await expect.poll(renewals, { timeout: 5000 }).toBeGreaterThanOrEqual(3);
      expect(project.changes).toHaveLength(1);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    }
    await acknowledged();
    const renewed = renewals();
    await connection.flush();
    subscription.unsubscribe();
    expect(signals.at(-1)).toBe('+ACK');
    expect(renewals()).toBe(renewed);
  });

  it('starts no waiting deliveries once a graceful shutdown begins', async () => {
    const blocked = gatewayDsl.nats.controlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const { runtime, adapter } = await broker.startConsumer(blocked);
    await Promise.all(
      Array.from({ length: concurrency + 2 }, (_, index) => publish(publishedEvent(`evt_${index}`)))
    );
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
    const stopped = runtime.dispose();
    await expect.poll(() => Effect.runPromise(adapter.check())).toBe(false);
    await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    await stopped;
    expect(blocked.changes).toHaveLength(concurrency);
    const project = gatewayDsl.nats.controlledProjection();
    await broker.startConsumer(project);
    // Deliveries that were not returned stay hidden for the 30 s acknowledgement deadline.
    await acknowledged();
    expect(project.changes).toHaveLength(2);
  });

  it('stops promptly while deliveries are stuck, and returns them to the broker', async () => {
    const blocked = gatewayDsl.nats.controlledProjection();
    blocked.everyEffect = Effect.never;
    const { runtime } = await broker.startConsumer(blocked);
    await Promise.all(
      Array.from({ length: concurrency }, (_, index) => publish(publishedEvent(`evt_${index}`)))
    );
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
    const started = performance.now();
    await runtime.dispose();
    expect(performance.now() - started).toBeLessThan(3000);
    const project = gatewayDsl.nats.controlledProjection();
    await broker.startConsumer(project);
    // Deliveries that were not returned stay hidden for the 30 s acknowledgement deadline.
    await acknowledged();
    expect(new Set(project.changes.map(({ occurrence }) => occurrence.id)).size).toBe(concurrency);
  });

  it('handles eight deletions at the same time and leaves the rest to other replicas', async () => {
    const blocked = gatewayDsl.nats.controlledProjection();
    const project = gatewayDsl.nats.controlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const ids = Array.from({ length: 16 }, (_, index) => `deletion-${index}`);
    try {
      await broker.startConsumer(blocked);
      await Promise.all(ids.map((id) => broker.publish('wallpaper.deleted', deletedEvent(id))));
      await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(8);
      await broker.startConsumer(project);
      await expect.poll(() => project.changes.length, { timeout: 10000 }).toBeGreaterThan(0);
      expect(blocked.changes).toHaveLength(8);
    } finally {
      await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    }
    const handled = () =>
      [...blocked.changes, ...project.changes].map(({ occurrence }) => occurrence.id).sort();
    await expect.poll(handled, { timeout: 10000 }).toEqual([...ids].sort());
  });

  it('bounds color deliveries held across graceful shutdown so a backlog drains promptly', async () => {
    const blocked = gatewayDsl.nats.controlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const { runtime, adapter } = await broker.startConsumer(blocked);
    const colorPending = () =>
      broker.consumerPending('WALLPAPER', 'gateway-wallpaper-colors-extracted-v1');
    const ids = Array.from({ length: 16 }, (_, index) => `color-${index}`);
    await Promise.all(
      ids.map((id) => broker.publish('wallpaper.colors.extracted', colorsEvent(id)))
    );
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(2);
    expect((await colorPending()).unacknowledged).toBeLessThanOrEqual(3);
    const stopped = runtime.dispose();
    await expect.poll(() => Effect.runPromise(adapter.check())).toBe(false);
    await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    await stopped;
    expect(blocked.changes).toHaveLength(2);
    const project = gatewayDsl.nats.controlledProjection();
    await broker.startConsumer(project);
    await broker.expectAcknowledged('WALLPAPER', 'gateway-wallpaper-colors-extracted-v1');
    expect(project.changes).toHaveLength(14);
  });
});
