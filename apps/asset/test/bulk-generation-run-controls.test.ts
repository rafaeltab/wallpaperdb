import { describe, expect, it } from 'vitest';
import { harness, revision, wallpapers } from './fixtures/bulk-generation-runs.js';
import { capabilityTests } from './helpers/tags.js';

type Harness = ReturnType<typeof harness>;
const control = (bulk: Harness, operation: 'pause' | 'resume', runId: string, key?: string) =>
  bulk.use((port) => port[operation]({ idempotencyKey: key ?? crypto.randomUUID(), runId }));

describe('pausing, resuming and replanning bulk generation runs', capabilityTests, () => {
  it('starts no new file once paused, and is paused after its running files finish', async () => {
    const bulk = harness({ runWindow: 1 });
    try {
      const [first, second, third] = [0, 1, 2].map(() => bulk.store.addAsset('wallpaper'));
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      expect(bulk.store.pendingGenerations()).toEqual([first]);
      expect(await control(bulk, 'pause', run.runId)).toMatchObject({
        kind: 'changed',
        run: { state: 'pausing' },
      });
      await bulk.drain();
      expect((await bulk.read(run.runId)).run.state).toBe('pausing');
      bulk.store.finishGeneration(first ?? '');
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'paused',
        progress: { dispatched: 1, completed: 1 },
      });
      expect([second, third].map((assetId) => bulk.store.schedules(assetId ?? ''))).toEqual([0, 0]);
    } finally {
      await bulk.close();
    }
  });

  it('resumes from durable progress and generates every remaining file once', async () => {
    const bulk = harness({ runWindow: 1 });
    try {
      const assets = [0, 1, 2].map(() => bulk.store.addAsset('wallpaper'));
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      await control(bulk, 'pause', run.runId);
      bulk.store.finishGeneration(assets[0] ?? '');
      await bulk.drain();
      expect(await control(bulk, 'resume', run.runId)).toMatchObject({
        kind: 'changed',
        run: { state: 'running' },
      });
      for (const assetId of assets.slice(1)) {
        await bulk.drain();
        expect(bulk.store.pendingGenerations()).toEqual([assetId]);
        bulk.store.finishGeneration(assetId);
      }
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'completed',
        progress: { dispatched: 3, completed: 3 },
      });
      expect(assets.map((assetId) => bulk.store.schedules(assetId))).toEqual([1, 1, 1]);
    } finally {
      await bulk.close();
    }
  });

  it('settles a replaced run without dispatching more, and never resumes it', async () => {
    const bulk = harness({ runWindow: 1 });
    try {
      const [first, second] = [0, 1].map(() => bulk.store.addAsset('wallpaper'));
      const run = await bulk.started(wallpapers);
      await bulk.drain();
      bulk.store.activate('revision-b');
      bulk.store.activate(revision);
      bulk.store.finishGeneration(first ?? '');
      await bulk.drain();
      expect((await bulk.read(run.runId)).run).toMatchObject({
        state: 'needs-replan',
        progress: { dispatched: 1, completed: 1 },
      });
      expect(bulk.store.schedules(second ?? '')).toBe(0);
      expect(await control(bulk, 'resume', run.runId)).toEqual({
        kind: 'rejected',
        reason: 'needs-replan',
      });
      const replanned = await bulk.ready(wallpapers);
      expect((await bulk.start(replanned.planId)).kind).toBe('started');
    } finally {
      await bulk.close();
    }
  });

  it('replays an equal control, and rejects invalid, unknown or conflicting ones', async () => {
    const bulk = harness();
    try {
      const run = await bulk.started(wallpapers);
      const paused = await control(bulk, 'pause', run.runId, 'pause-key');
      expect(paused).toMatchObject({ kind: 'changed', run: { state: 'paused' } });
      expect(await control(bulk, 'pause', run.runId, 'pause-key')).toMatchObject({
        kind: 'replayed',
        run: { runId: run.runId, state: 'paused' },
      });
      expect(await control(bulk, 'pause', run.runId)).toMatchObject({ kind: 'unchanged' });
      for (const [runId, key, reason] of [
        [run.runId, 'pause-key', 'idempotency-conflict'],
        ['run_unknown', undefined, 'run-not-found'],
        ['run unknown', undefined, 'invalid-request'],
        [run.runId, 'key with spaces', 'invalid-request'],
      ] as const)
        expect(await control(bulk, 'resume', runId, key)).toEqual({ kind: 'rejected', reason });
    } finally {
      await bulk.close();
    }
  });
});
