import { createHash, randomUUID } from 'node:crypto';
import { Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { materializationPostgresLayer } from '../src/adapters/materialization/index.js';
import {
  Materialization,
  MaterializationStore,
} from '../src/capabilities/materialization/index.js';
import { MaterializedBytes, SourceStore } from '../src/capabilities/sources/index.js';
import { materializationStoreContract } from './contracts/materialization-store.js';
import {
  authority,
  type MaterializationStack,
  outcomeOf,
  ownerHeaders as headers,
  photo,
  startMaterializationStack,
  targetName as target,
} from './fixtures/materialization-stack.js';
import { drivenAdapterIntegrationTests, serviceCompositionTests } from './helpers/tags.js';

let stack: MaterializationStack;
beforeAll(async () => {
  stack = await startMaterializationStack('materialization-private');
}, 180000);
afterAll(async () => {
  await stack?.close();
});

describe('materialization after Source acceptance', serviceCompositionTests, () => {
  it('stores applicable SDR targets without private metadata, and delivery serves them', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    const input = await photo(2560, 1440);
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const source = await stack.add(assetId, '0', input);
    await stack.reconcile();

    const reports = await stack.report(assetId);
    const counts: Record<string, number> = {};
    for (const { outcome } of reports) counts[outcome.kind] = (counts[outcome.kind] ?? 0) + 1;
    expect(counts).toEqual({ materialized: 3, source: 2, inapplicable: 20 });
    expect(outcomeOf(reports, '3840x2160 sdr')).toEqual({
      kind: 'inapplicable',
      reason: 'no-full-frame-source',
    });
    expect(outcomeOf(reports, '2560x1440 sdr')).toEqual({
      kind: 'source',
      sourceId: source.sourceId,
    });
    const stored = outcomeOf(reports, '1920x1080 sdr');
    if (stored?.kind !== 'materialized') throw new Error('Expected a stored rendition');

    const delivered = await stack.app.inject({ url: `/assets/${assetId}?w=1920&h=1080` });
    expect(delivered.statusCode).toBe(200);
    expect(delivered.headers['content-type']).toBe('image/jpeg');
    expect(String(delivered.headers.etag)).toContain(stored.materializedId);
    const output = await sharp(delivered.rawPayload).metadata();
    expect(output).toMatchObject({ width: 1920, height: 1080, format: 'jpeg' });
    expect(output.exif).toBeUndefined();
    expect(output.xmp).toBeUndefined();
    expect(output.iptc).toBeUndefined();
  });

  it('commits once across an ambiguous record and replays the same identities', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    await stack.add(assetId, '0', await photo(1920, 1080));
    stack.hooks.written.length = 0;
    stack.hooks.ambiguousRecords = 1;
    await stack.reconcile();
    // The retry finds the committed record and reuses its identity.
    const settled = async () => {
      const reports = await stack.report(assetId);
      return reports.length > 0 && reports.every(({ outcome }) => outcome.kind !== 'failed');
    };
    for (let attempt = 0; attempt < 5 && !(await settled()); attempt++)
      await stack.materialization.runPromise(Materialization.use((port) => port.run(20)));
    const reports = await stack.report(assetId);
    const stored = reports.flatMap((item) =>
      item.outcome.kind === 'materialized' ? [{ size: target(item), ...item.outcome }] : []
    );
    expect(stored.map((item) => item.size).sort()).toEqual(['1280x720 sdr', '1600x900 sdr']);
    // Each identity was written once: the replay did not generate again.
    expect([...stack.hooks.written].sort()).toEqual(
      stored.map((item) => item.materializedId).sort()
    );
    for (const { size, materializedId } of stored) {
      const [width, height] = (size.split(' ')[0] ?? '').split('x');
      const delivered = await stack.app.inject({
        url: `/assets/${assetId}?w=${width}&h=${height}`,
      });
      expect(String(delivered.headers.etag)).toContain(materializedId);
    }
  });

  it('never makes output of a Source withdrawn during generation eligible', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    const first = await stack.add(assetId, '0', await photo(2560, 1440));
    const second = await stack.add(assetId, first.sourceSetRevision, await photo(1920, 1080));
    await stack.inspect();
    stack.hooks.written.length = 0;
    stack.hooks.beforeProcess = async (job) => {
      if (job.sourceId !== second.sourceId || job.width !== 1280) return;
      const withdrawn = await stack.app.inject({
        method: 'DELETE',
        url: `/assets/${assetId}/sources/${second.sourceId}`,
        headers,
        payload: { expectedSourceSetRevision: second.sourceSetRevision },
      });
      expect(withdrawn.statusCode).toBe(200);
    };
    try {
      await stack.materialization.runPromise(Materialization.use((port) => port.run(1)));
    } finally {
      stack.hooks.beforeProcess = async () => undefined;
    }
    expect(outcomeOf(await stack.report(assetId), '1280x720 sdr')).toEqual({
      kind: 'inapplicable',
      reason: 'source-withdrawn',
    });
    // The withdrawal scheduled the Asset again, so the remaining Source supplies the target.
    await stack.materialize();
    expect(outcomeOf(await stack.report(assetId), '1280x720 sdr')).toMatchObject({
      kind: 'materialized',
      sourceId: first.sourceId,
    });
    const late = stack.hooks.written[0];
    if (!late) throw new Error('Expected written output');
    const delivered = await stack.app.inject({ url: `/assets/${assetId}?w=1280&h=720` });
    expect(delivered.statusCode).toBe(200);
    expect(String(delivered.headers.etag)).not.toContain(late);
    expect(String(delivered.headers.etag)).not.toContain(second.sourceId);
    // The fence outlasts the refusal: a delayed writer cannot restore the output.
    const bytes = new Uint8Array([1]);
    const restore = await stack.materialization.runPromiseExit(
      MaterializedBytes.use((port) =>
        port.put(assetId, late, bytes, createHash('sha256').update(bytes).digest('hex'))
      )
    );
    expect(Exit.isFailure(restore)).toBe(true);
  });

  it('resumes an Asset interrupted between sizes without losing or repeating one', {
    timeout: 180000,
  }, async () => {
    const assetId = await stack.createWallpaper();
    await stack.add(assetId, '0', await photo(2560, 1440));
    await stack.inspect();
    stack.hooks.written.length = 0;
    const reads: string[] = [];
    stack.hooks.beforeSourceRead = async (id) => reads.push(id);
    let started = 0;
    const second = new Promise<void>((reached) => {
      stack.hooks.beforeProcess = () => {
        if (++started < 2) return Promise.resolve();
        reached();
        return new Promise(() => undefined);
      };
    });
    const run = stack.materialization.runFork(Materialization.use((port) => port.run(1)));
    await second;
    await Effect.runPromise(Fiber.interrupt(run));
    const beforeRestart = [...stack.hooks.written];
    expect(beforeRestart).toHaveLength(1);

    stack.hooks.beforeProcess = async () => undefined;
    // The interrupted run's lease expires.
    await stack.pool.query(
      'UPDATE materialization_jobs SET available_at = now() WHERE asset_id = $1',
      [assetId]
    );
    await stack.materialize();
    stack.hooks.beforeSourceRead = async () => undefined;
    const stored = (await stack.report(assetId)).flatMap(({ outcome }) =>
      outcome.kind === 'materialized' ? [outcome.materializedId] : []
    );
    expect(stored).toHaveLength(3);
    expect([...stack.hooks.written].sort()).toEqual([...stored].sort());
    // One read before the interruption and one for every size after it.
    expect(reads).toEqual([assetId, assetId]);
  });
});

materializationStoreContract(drivenAdapterIntegrationTests, async () => {
  const runtime = ManagedRuntime.make(
    Layer.merge(
      materializationPostgresLayer({
        databaseUrl: stack.postgres.getConnectionUri(),
        maxAttempts: 3,
        retryDelayMs: 1,
        leaseMs: 30000,
      }),
      stack.sourceRuntime()
    )
  );
  const port = await runtime.runPromise(MaterializationStore);
  const sources = await runtime.runPromise(SourceStore);
  return {
    port,
    revision: authority.materialization.revision,
    schedule: async (assetId) => {
      await stack.pool.query(
        `INSERT INTO owned_assets (id, application_id, asset_type, owner_namespace, owner_subject) VALUES ($1, 'wallpaper', 'wallpaper', 'clerk', 'owner') ON CONFLICT DO NOTHING`,
        [assetId]
      );
      const sourceId = `source_${randomUUID()}`;
      await Effect.runPromise(
        sources.transact(assetId, null, (state) => {
          if (!state) throw new Error('Missing Asset');
          state.sources.push({
            sourceId,
            layout: 'asset-layout-1',
            facts: {
              model: 'sdr-jpeg',
              mimeType: 'image/jpeg',
              width: 1920,
              height: 1080,
              byteLength: 100,
              digest: '1'.repeat(64),
            },
          });
          state.defaultSourceId ??= sourceId;
          return { state, result: undefined };
        })
      );
    },
    recordOutput: async (assetId, { sourceId, materializedId }) => {
      await stack.pool.query(
        `INSERT INTO materialized_renditions (id, asset_id, source_id, source_digest, profile_revision, facts) VALUES ($1, $2, $3, $4, 'sdr-hq-1', '{}')`,
        [materializedId, assetId, sourceId, '1'.repeat(64)]
      );
    },
    activate: async (revision) => {
      await stack.pool.query(
        'UPDATE asset_configuration SET materialization_revision = $1 WHERE id = 1',
        [revision]
      );
    },
    expireLease: async (assetId) => {
      await stack.pool.query(
        "UPDATE materialization_jobs SET available_at = now() - interval '1 second' WHERE asset_id = $1 AND status = 'running'",
        [assetId]
      );
    },
    close: () => runtime.dispose(),
  };
});
