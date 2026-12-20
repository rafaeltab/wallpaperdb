import { createHash } from 'node:crypto';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { SourceFailure, type SourceState } from '../src/capabilities/sources/index.js';
import {
  customTargets,
  harness,
  inspected,
  jpeg,
  summary,
  wallpaper,
} from './fixtures/materialization-harness.js';
import { processed, storedOutput } from './fixtures/materialized.js';
import { capabilityTests } from './helpers/tags.js';

/** The full-resolution SDR target: the Default Source's own size, converted to sRGB. */
const fullResolution = customTargets({ w: 'inherit', h: 'inherit', range: 'sdr', gamut: 'srgb' });

/** A Display P3 Default Source, which the sRGB target must convert, beside an sRGB Source. */
function wideGamutDefault(): SourceState {
  const state = wallpaper([jpeg('source_p3', 2560, 1440), jpeg('source_srgb', 1920, 1080)]);
  return {
    ...state,
    inspections: {
      source_p3: {
        status: 'inspected',
        facts: { range: 'sdr', gamut: 'p3', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
      },
      source_srgb: inspected,
    },
  };
}

const materializedIds = (reports: Awaited<ReturnType<ReturnType<typeof harness>['report']>>) =>
  reports.flatMap(({ outcome }) =>
    outcome.kind === 'materialized' ? [outcome.materializedId] : []
  );

const selectDefault = (asset: ReturnType<typeof harness>, sourceId: string) =>
  Effect.runPromise(
    asset.sources.port.transact('asset_1', null, (state) => {
      if (!state) throw new Error('Missing Asset');
      state.defaultSourceId = sourceId;
      return { state, result: undefined };
    })
  );

/** Obsolete stored outputs of the sRGB Source that no configured target produces. */
function obsolete(count: number) {
  return Array.from({ length: count }, (_, index) => {
    const bytes = new TextEncoder().encode(`obsolete-${index}`);
    return {
      bytes,
      rendition: storedOutput({
        materializedId: createHash('sha256').update(`obsolete-${index}`).digest('hex'),
        sourceId: 'source_srgb',
        sourceDigest: 'source_srgb'.padEnd(64, '0'),
        bytes,
        width: 640 + index,
        height: 360,
        format: 'jpg',
      }),
    };
  });
}

describe('retirement of obsolete targets', capabilityTests, () => {
  it('reconciles a new Default against the new selection and retires the old output', async () => {
    const asset = harness(wideGamutDefault(), { configuration: fullResolution });
    try {
      await asset.run();
      const [before] = await asset.report();
      if (before?.outcome.kind !== 'materialized') throw new Error('Expected stored output');
      expect(before.outcome.sourceId).toBe('source_p3');
      expect(asset.bytes.objects.size).toBe(1);

      await selectDefault(asset, 'source_srgb');
      asset.store.schedule('asset_1');
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });

      expect(summary(await asset.report())).toEqual(['inheritxinherit sdr: source']);
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'source',
        sourceId: 'source_srgb',
      });
      // The output no target produces is withdrawn and its bytes are gone.
      expect(asset.bytes.objects.size).toBe(0);
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('generates the same identity again after it was retired', async () => {
    const asset = harness(wideGamutDefault(), { configuration: fullResolution });
    try {
      await asset.run();
      const first = materializedIds(await asset.report());
      await selectDefault(asset, 'source_srgb');
      asset.store.schedule('asset_1');
      await asset.run();
      await selectDefault(asset, 'source_p3');
      asset.store.schedule('asset_1');
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(materializedIds(await asset.report())).toEqual(first);
      expect([...asset.bytes.objects.keys()]).toEqual([`asset_1/${first[0]}`]);
    } finally {
      await asset.dispose();
    }
  });

  it('keeps outputs that current targets still produce', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]));
    try {
      await asset.run();
      const kept = materializedIds(await asset.report());
      asset.store.schedule('asset_1');
      await asset.run();
      expect(materializedIds(await asset.report())).toEqual(kept);
      expect([...asset.bytes.objects.keys()].sort()).toEqual(
        kept.map((id) => `asset_1/${id}`).sort()
      );
    } finally {
      await asset.dispose();
    }
  });

  it('retires obsolete outputs in bounded batches across runs', async () => {
    const stale = obsolete(20);
    const asset = harness(
      { ...wideGamutDefault(), materialized: stale.map(({ rendition }) => rendition) },
      { configuration: fullResolution }
    );
    for (const { rendition, bytes } of stale)
      asset.bytes.objects.set(`asset_1/${rendition.materializedId}`, bytes);
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      // The first run stores its target and retires one bounded batch.
      expect(asset.bytes.objects.size).toBe(1 + 20 - 16);
      // The unfinished run is pending again without spending an attempt.
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect([...asset.bytes.objects.keys()]).toEqual(
        materializedIds(await asset.report()).map((id) => `asset_1/${id}`)
      );
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
    } finally {
      await asset.dispose();
    }
  });

  it('keeps the earlier output while its replacement fails', async () => {
    let failing = false;
    const wide = wideGamutDefault();
    const asset = harness(
      {
        ...wide,
        inspections: { ...wide.inspections, source_srgb: wide.inspections?.source_p3 ?? inspected },
      },
      {
        configuration: fullResolution,
        onProcess: (job) =>
          failing
            ? Effect.fail(
                new SourceFailure({ operation: 'process', cause: 'corrupt', persistent: true })
              )
            : processed(job),
      }
    );
    try {
      await asset.run();
      const earlier = materializedIds(await asset.report());
      await selectDefault(asset, 'source_srgb');
      asset.store.schedule('asset_1');
      failing = true;
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(summary(await asset.report())).toEqual(['inheritxinherit sdr: failed (processing)']);
      expect([...asset.bytes.objects.keys()]).toEqual(earlier.map((id) => `asset_1/${id}`));
    } finally {
      await asset.dispose();
    }
  });

  it('discards bytes of an interrupted write that no current target produces', async () => {
    const asset = harness(wideGamutDefault(), {
      configuration: fullResolution,
      recordFailures: 1,
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(asset.bytes.objects.size).toBe(1);
      await selectDefault(asset, 'source_srgb');
      asset.store.schedule('asset_1');
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(asset.bytes.objects.size).toBe(0);
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });
});
