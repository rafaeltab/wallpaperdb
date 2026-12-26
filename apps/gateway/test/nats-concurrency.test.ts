import { Deferred, Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import type { ProjectionOutcome } from '../src/capabilities/projection/index.js';
import { measuredAsset } from './helpers/colors.js';
import {
  ControlledProjection,
  natsProjectionFixture,
  publishedEvent,
  timestamp,
} from './helpers/nats-projection.js';
import { drivingAdapterIntegrationTests } from './helpers/tags.js';

/** Deliveries of `wallpaper.published` that one instance handles at the same time. */
const concurrency = 64;

function colorsEvent(id: string): string {
  const change = measuredAsset(`asset-${id}`, `source-${id}`);
  return JSON.stringify({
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
      revision: change.revision,
      provenance: change.provenance,
      measurements: change.descriptor,
    },
  });
}

const deletedEvent = (id: string) =>
  JSON.stringify({
    specversion: '1.0',
    source: 'https://wallpaperdb/wallpaper',
    id,
    type: 'wallpaper.deleted',
    time: timestamp,
    data: { wallpaperId: `wallpaper-${id}`, assetId: `asset-${id}`, version: 2 },
  });

describe('Concurrent NATS deliveries', drivingAdapterIntegrationTests, () => {
  const { tester, consumer, publish, pending, acknowledged } = natsProjectionFixture();

  it('bounds the deliveries a blocked replica holds and leaves the rest to other replicas', async () => {
    const blocked = new ControlledProjection();
    const project = new ControlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const ids = Array.from({ length: 200 }, (_, index) => `evt_parallel_${index}`);
    try {
      await consumer(blocked);
      await Promise.all(ids.map((id) => publish(publishedEvent(id))));
      await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
      const held = await pending();
      expect(held.unacknowledged).toBeLessThanOrEqual(concurrency + 2);
      await consumer(project);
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
    const project = new ControlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    project.everyEffect = Deferred.await(release);
    const signals: string[] = [];
    const connection = await tester.nats.getConnection();
    const subscription = connection.subscribe('$JS.ACK.WALLPAPER.>', {
      callback: (_error, message) => signals.push(message.string()),
    });
    const renewals = () => signals.filter((signal) => signal === '+WPI').length;
    try {
      await consumer(project, { inProgressIntervalMs: 20 });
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
    const blocked = new ControlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const { runtime, adapter } = await consumer(blocked);
    await Promise.all(
      Array.from({ length: concurrency + 2 }, (_, index) => publish(publishedEvent(`evt_${index}`)))
    );
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
    const stopped = runtime.dispose();
    await expect.poll(() => Effect.runPromise(adapter.check())).toBe(false);
    await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    await stopped;
    expect(blocked.changes).toHaveLength(concurrency);
    const project = new ControlledProjection();
    await consumer(project);
    // Deliveries that were not returned stay hidden for the 30 s acknowledgement deadline.
    await acknowledged();
    expect(project.changes).toHaveLength(2);
  });

  it('stops promptly while deliveries are stuck, and returns them to the broker', async () => {
    const blocked = new ControlledProjection();
    blocked.everyEffect = Effect.never;
    const { runtime } = await consumer(blocked);
    await Promise.all(
      Array.from({ length: concurrency }, (_, index) => publish(publishedEvent(`evt_${index}`)))
    );
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(concurrency);
    const started = performance.now();
    await runtime.dispose();
    expect(performance.now() - started).toBeLessThan(3000);
    const project = new ControlledProjection();
    await consumer(project);
    // Deliveries that were not returned stay hidden for the 30 s acknowledgement deadline.
    await acknowledged();
    expect(new Set(project.changes.map(({ occurrence }) => occurrence.id)).size).toBe(concurrency);
  });

  it('handles eight deletions at the same time and leaves the rest to other replicas', async () => {
    const blocked = new ControlledProjection();
    const project = new ControlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const ids = Array.from({ length: 16 }, (_, index) => `deletion-${index}`);
    const js = await tester.nats.getJsClient();
    try {
      await consumer(blocked);
      await Promise.all(ids.map((id) => js.publish('wallpaper.deleted', deletedEvent(id))));
      await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(8);
      await consumer(project);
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
    const blocked = new ControlledProjection();
    const release = Effect.runSync(Deferred.make<ProjectionOutcome>());
    blocked.everyEffect = Deferred.await(release);
    const { runtime, adapter } = await consumer(blocked);
    const js = await tester.nats.getJsClient();
    const manager = await (await tester.nats.getConnection()).jetstreamManager();
    const colorPending = async () => {
      const info = await manager.consumers.info(
        'WALLPAPER',
        'gateway-wallpaper-colors-extracted-v1'
      );
      return { waiting: info.num_pending, unacknowledged: info.num_ack_pending };
    };
    const ids = Array.from({ length: 16 }, (_, index) => `color-${index}`);
    await Promise.all(ids.map((id) => js.publish('wallpaper.colors.extracted', colorsEvent(id))));
    await expect.poll(() => blocked.changes.length, { timeout: 5000 }).toBe(2);
    expect((await colorPending()).unacknowledged).toBeLessThanOrEqual(3);
    const stopped = runtime.dispose();
    await expect.poll(() => Effect.runPromise(adapter.check())).toBe(false);
    await Effect.runPromise(Deferred.succeed(release, { _tag: 'Completed' }));
    await stopped;
    expect(blocked.changes).toHaveLength(2);
    const project = new ControlledProjection();
    await consumer(project);
    await expect
      .poll(colorPending, { timeout: 10000, interval: 20 })
      .toEqual({ waiting: 0, unacknowledged: 0 });
    expect(project.changes).toHaveLength(14);
  });
});
