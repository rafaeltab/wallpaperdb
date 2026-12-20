import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { activateLifecycle } from '../src/adapters/lifecycle/index.js';
import { parseAuthority } from '../src/authority.js';
import { Materialization } from '../src/capabilities/materialization/index.js';
import { authorityFixture } from './fixtures/authority.js';
import {
  authority,
  type MaterializationStack,
  outcomeOf,
  ownerHeaders as headers,
  photo,
  startMaterializationStack,
} from './fixtures/materialization-stack.js';
import { serviceCompositionTests } from './helpers/tags.js';

let stack: MaterializationStack;
beforeAll(async () => {
  stack = await startMaterializationStack('materialization-triggers');
}, 180000);
afterAll(async () => {
  await stack?.close();
});

const fullResolution = 'inheritxinherit sdr';
const job = async (assetId: string) =>
  (
    await stack.pool.query<{ generation: number; status: string; due: boolean }>(
      'SELECT generation, status, available_at <= now() AS due FROM materialization_jobs WHERE asset_id = $1',
      [assetId]
    )
  ).rows[0];
const recorded = async (assetId: string) =>
  (
    await stack.pool.query<{ id: string }>(
      'SELECT id FROM materialized_renditions WHERE asset_id = $1 ORDER BY id',
      [assetId]
    )
  ).rows.map((row) => row.id);

describe('target reconciliation after Asset changes', serviceCompositionTests, () => {
  it('reconciles a new Default against the new selection and retires the old output', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    const wide = await stack.add(assetId, '0', await photo(2400, 1350, { p3: true }));
    const srgb = await stack.add(assetId, wide.sourceSetRevision, await photo(1920, 1080));
    await stack.reconcile();
    const before = outcomeOf(await stack.report(assetId), fullResolution);
    if (before?.kind !== 'materialized') throw new Error('Expected the converted Default');
    expect(before.sourceId).toBe(wide.sourceId);
    expect(await recorded(assetId)).toContain(before.materializedId);

    const selected = await stack.app.inject({
      method: 'PUT',
      url: `/assets/${assetId}/default-source`,
      headers,
      payload: { sourceId: srgb.sourceId, expectedSourceSetRevision: srgb.sourceSetRevision },
    });
    expect(selected.statusCode).toBe(200);
    expect(await job(assetId)).toMatchObject({ status: 'pending', due: true });
    await stack.materialize();

    expect(outcomeOf(await stack.report(assetId), fullResolution)).toEqual({
      kind: 'source',
      sourceId: srgb.sourceId,
    });
    expect(await recorded(assetId)).not.toContain(before.materializedId);
    // The retired output keeps its bytes, marked for Source cleanup to fence.
    expect(
      (
        await stack.pool.query(
          'SELECT source_id, materialized_id FROM materialization_writes WHERE asset_id = $1',
          [assetId]
        )
      ).rows
    ).toEqual([{ source_id: wide.sourceId, materialized_id: before.materializedId }]);
    const delivered = await stack.app.inject({ url: `/assets/${assetId}?w=2400&h=1350` });
    expect(delivered.statusCode).toBe(200);
    expect(String(delivered.headers.etag)).not.toContain(before.materializedId);

    const restored = await stack.app.inject({
      method: 'PUT',
      url: `/assets/${assetId}/default-source`,
      headers,
      payload: {
        sourceId: wide.sourceId,
        expectedSourceSetRevision: selected.json<{ sourceSetRevision: string }>()
          .sourceSetRevision,
      },
    });
    expect(restored.statusCode).toBe(200);
    await stack.materialize();
    // Native processing reproduces the retired output, so its kept bytes are recorded again.
    expect(outcomeOf(await stack.report(assetId), fullResolution)).toEqual(before);
    expect(await recorded(assetId)).toContain(before.materializedId);
  });

  it('reconciles once useful inspection completes', { timeout: 180000 }, async () => {
    const assetId = await stack.createWallpaper();
    await stack.add(assetId, '0', await photo(1920, 1080));
    // Selection waits for inspection without spending an attempt.
    await stack.materialize();
    expect(await stack.report(assetId)).toEqual([]);
    const waiting = await job(assetId);
    await stack.inspect();
    expect(await job(assetId)).toMatchObject({
      generation: (waiting?.generation ?? 0) + 1,
      status: 'pending',
      due: true,
    });
    await stack.materialize();
    expect(outcomeOf(await stack.report(assetId), '1280x720 sdr')).toMatchObject({
      kind: 'materialized',
    });
  });

  it('generates nothing for existing Assets under a new revision, and keeps safe outputs', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    await stack.add(assetId, '0', await photo(1920, 1080));
    await stack.reconcile();
    const stored = outcomeOf(await stack.report(assetId), '1280x720 sdr');
    if (stored?.kind !== 'materialized') throw new Error('Expected stored output');

    const raw = authorityFixture();
    const wallpaper = raw.assetTypes.wallpaper as { materialization?: { renditions: unknown[] } };
    wallpaper.materialization = { renditions: [{ w: 2560, h: 1440, range: 'sdr', gamut: 'srgb' }] };
    const next = parseAuthority(raw);
    expect(next.materialization.revision).not.toBe(authority.materialization.revision);
    const url = stack.postgres.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, next));
    try {
      stack.hooks.written.length = 0;
      expect(await stack.materializeUnder(next.materialization)).toEqual({
        completed: 0,
        failed: 0,
      });
      // The replica on the earlier revision stops claiming as well.
      expect(await stack.materialize()).toEqual({ completed: 0, failed: 0 });
      expect(stack.hooks.written).toEqual([]);
      const delivered = await stack.app.inject({ url: `/assets/${assetId}?w=1280&h=720` });
      expect(String(delivered.headers.etag)).toContain(stored.materializedId);
    } finally {
      await Effect.runPromise(activateLifecycle(url, authority));
    }
  });

  it('announces changed delivery support through the capability revision', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    await stack.add(assetId, '0', await photo(1920, 1080));
    await stack.reconcile();
    const revision = async () => {
      const snapshot = await stack.app.inject({ url: `/assets/${assetId}/capabilities` });
      expect(snapshot.statusCode).toBe(200);
      return BigInt(snapshot.json<{ revision: string }>().revision);
    };
    const announce = () =>
      stack.materialization.runPromise(Materialization.use((port) => port.announce(100)));
    const before = await revision();
    const raw = authorityFixture();
    const stricter = parseAuthority({ ...raw, renditionReuse: { lossyMaxPsnrLossDb: 0 } });
    expect(stricter.materialization.supportRevision).not.toBe(
      authority.materialization.supportRevision
    );
    const url = stack.postgres.getConnectionUri();
    await Effect.runPromise(activateLifecycle(url, stricter));
    try {
      while ((await announce()) > 0);
      expect(await revision()).toBe(before + 1n);
      // Announcing generates nothing.
      expect(await stack.materializeUnder(stricter.materialization)).toEqual({
        completed: 0,
        failed: 0,
      });
    } finally {
      await Effect.runPromise(activateLifecycle(url, authority));
    }
  });
});
