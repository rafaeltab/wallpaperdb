import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { SourceFailure } from '../src/capabilities/sources/index.js';
import {
  customTargets,
  harness,
  hdrAvif,
  hdrInspected,
  jpeg,
  png,
  wallpaper,
} from './fixtures/materialization-harness.js';
import { processed } from './fixtures/materialized.js';
import { asset as reuseAsset, harness as delivery, stored } from './fixtures/materialized-reuse.js';
import { capabilityTests } from './helpers/tags.js';

const hd = customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' });
const source = () => wallpaper([jpeg('source_a', 2560, 1440)]);
const identities = (reports: Awaited<ReturnType<ReturnType<typeof harness>['report']>>) =>
  reports.flatMap(({ outcome }) =>
    outcome.kind === 'materialized' ? [outcome.materializedId] : []
  );

describe('materialization settlement', capabilityTests, () => {
  it('settles every write it stores, so none stays pending', async () => {
    const asset = harness(source(), { configuration: hd });
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('settles the fenced write of a Source withdrawn before its record', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440), jpeg('source_b', 1920, 1080)]), {
      configuration: hd,
      onProcess: (job, sources) =>
        sources.port
          .transact('asset_1', null, (state) => {
            if (!state) throw new Error('Missing Asset');
            state.sources = state.sources.filter((item) => item.sourceId !== job.sourceId);
            return { state, result: undefined };
          })
          .pipe(Effect.andThen(processed(job)), Effect.orDie),
    });
    try {
      await asset.run();
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('keeps the bytes of an active Source’s unrecorded write and stores them on retry', async () => {
    const asset = harness(source(), { configuration: hd, recordFailures: 1 });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(await asset.pendingWrites()).toHaveLength(1);
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(identities(await asset.report())).toHaveLength(1);
      expect(asset.bytes.objects.size).toBe(1);
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('settles a write whose record committed although the commit was reported lost', async () => {
    const asset = harness(source(), { configuration: hd, lostCommits: 1 });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(asset.jobs).toHaveLength(1);
      expect(asset.bytes.objects.size).toBe(1);
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });
  it('settles a recorded write once its target moves to another Source', async () => {
    const initial = source();
    const inspected = initial.inspections?.source_a;
    if (!inspected) throw new Error('Expected inspection');
    const asset = harness(
      { ...initial, inspections: { source_a: inspected, source_c: inspected } },
      { configuration: hd, lostCommits: 1 }
    );
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      await Effect.runPromise(
        asset.sources.port.transact('asset_1', null, (state) => {
          if (!state) throw new Error('Missing Asset');
          state.sources.push(jpeg('source_c', 1920, 1080));
          return { state, result: undefined };
        })
      );
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(asset.jobs.map((job) => job.sourceId)).toEqual(['source_a', 'source_c']);
      expect(asset.bytes.objects.size).toBe(2);
      // The target now comes from source_c, so source_a's output leaves eligibility.
      const [current] = (await asset.report()).flatMap(({ outcome }) =>
        outcome.kind === 'materialized' ? [outcome.materializedId] : []
      );
      expect(asset.sources.recorded).toEqual([current]);
      expect((await asset.pendingWrites()).map(({ sourceId }) => sourceId)).toEqual(['source_a']);
    } finally {
      await asset.dispose();
    }
  });
});

describe('materialization outcomes', capabilityTests, () => {
  it('treats a replayed record as stored', async () => {
    const asset = harness(source(), { configuration: hd, refuseRecords: 'replayed' });
    try {
      await asset.run();
      expect((await asset.report())[0]?.outcome).toMatchObject({ kind: 'materialized' });
    } finally {
      await asset.dispose();
    }
  });

  it('fails output whose facts do not match its plan and stores nothing', async () => {
    const asset = harness(source(), {
      configuration: hd,
      onProcess: (job) => processed({ ...job, width: job.width + 1 }),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'failed',
        reason: 'output-mismatch',
      });
      expect(asset.bytes.objects.size).toBe(0);
    } finally {
      await asset.dispose();
    }
  });

  it('stops without settling when processing is cut short by shutdown', async () => {
    const asset = harness(source(), {
      configuration: hd,
      onProcess: () =>
        Effect.fail(new SourceFailure({ operation: 'resize', cause: 'stop', bound: 'shutdown' })),
    });
    try {
      await expect(asset.run()).rejects.toMatchObject({ bound: 'shutdown' });
      expect(await asset.report()).toEqual([]);
      const alerts = await Effect.runPromise(asset.store.port.pendingAlerts(['wallpaper']));
      expect(alerts.alerts).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('completes an Asset without Sources, and one that no longer exists, with no outcomes', async () => {
    const asset = harness(wallpaper([]), { configuration: hd });
    asset.store.schedule('asset_gone');
    try {
      expect(await asset.run(5)).toEqual({ completed: 2, failed: 0 });
      expect(asset.jobs).toEqual([]);
      expect(await asset.report()).toEqual([]);
      expect(await asset.report('asset_gone')).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('retries the Asset when its Sources cannot be read', async () => {
    const asset = harness(source(), { configuration: hd, sourcesDown: true });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(asset.jobs).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('completes an Asset whose type has no configured targets', async () => {
    const plain = source();
    const asset = harness(
      { ...plain, asset: { ...plain.asset, assetType: 'unconfigured' } },
      {
        configuration: hd,
      }
    );
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(await asset.report()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it.each([
    [
      'depth',
      {
        ...jpeg('source_a', 2560, 1440),
        facts: { ...jpeg('source_a', 2560, 1440).facts, model: 'sdr-png', mimeType: 'image/png' },
      },
      { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 16 }, alpha: 'opaque' },
      { w: 1280, h: 720, format: 'png', depth: 'preserve', range: 'sdr', gamut: 'srgb' },
    ],
  ] as const)(
    'reports %s outside the stored profile as unqualified',
    async (reason, item, facts, target) => {
      const asset = harness(wallpaper([item], { status: 'inspected', facts }), {
        configuration: customTargets(target),
      });
      try {
        await asset.run();
        expect((await asset.report())[0]?.outcome).toEqual({ kind: 'unqualified', reason });
        expect(asset.jobs).toEqual([]);
      } finally {
        await asset.dispose();
      }
    }
  );

  it('reconciles several Assets in one run up to its limit', async () => {
    const second = source();
    const asset = harness(source(), {
      configuration: hd,
      other: { ...second, asset: { ...second.asset, id: 'asset_2' } },
    });
    try {
      expect(await asset.run(5)).toEqual({ completed: 2, failed: 0 });
    } finally {
      await asset.dispose();
    }
  });

  it('processes every target of an Asset in one scope that no other Asset enters', async () => {
    const configuration = customTargets(
      { w: 1920, h: 1080, range: 'sdr', gamut: 'srgb' },
      { w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }
    );
    const second = wallpaper([jpeg('source_b', 2560, 1440)]);
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration,
      other: { ...second, asset: { ...second.asset, id: 'asset_2' } },
    });
    try {
      expect(await asset.run(2)).toEqual({ completed: 2, failed: 0 });
      const visit = (id: string) => [`open ${id}`, `job ${id}`, `job ${id}`, `close ${id}`];
      expect(asset.processing).toEqual([...visit('asset_1'), ...visit('asset_2')]);
    } finally {
      await asset.dispose();
    }
  });

  it('stores PNG targets and gives each encoding its own identity', async () => {
    const asset = harness(source(), {
      configuration: customTargets(
        { w: 1280, h: 720, format: 'png', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'jpg', range: 'sdr', gamut: 'srgb' }
      ),
    });
    try {
      await asset.run();
      expect(new Set(identities(await asset.report())).size).toBe(2);
      expect(asset.jobs.map((job) => job.format).sort()).toEqual(['jpg', 'png']);
    } finally {
      await asset.dispose();
    }
  });

  it('reports no qualified path when inspection left the Source range unknown', async () => {
    const asset = harness(
      wallpaper([jpeg('source_a', 2560, 1440)], {
        status: 'inspected',
        facts: { range: null, gamut: null, depth: null, alpha: null },
      }),
      { configuration: hd }
    );
    try {
      await asset.run();
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'inapplicable',
        reason: 'no-qualified-path',
      });
    } finally {
      await asset.dispose();
    }
  });

  it.each([
    ['uninspectable', 'source-uninspectable'],
    ['failed', 'inspection-failed'],
  ] as const)(
    'reports an HDR target inapplicable when a potential HDR Source is %s',
    async (status, reason) => {
      const asset = harness(
        wallpaper([hdrAvif('source_hdr', 2560, 1440)], { status, facts: null }),
        {
          configuration: customTargets(
            { w: 1920, h: 1080, format: 'inherit', range: 'hdr', gamut: 'inherit' },
            { w: 1920, h: 1080, format: 'gif', range: 'hdr', gamut: 'inherit' }
          ),
        }
      );
      try {
        await asset.run();
        const reports = await asset.report();
        const byFormat = (format: string) =>
          reports.find(({ target }) => JSON.parse(target).format === format)?.outcome;
        expect(byFormat('inherit')).toEqual({ kind: 'inapplicable', reason });
        expect(byFormat('gif')).toEqual({ kind: 'inapplicable', reason: 'no-qualified-path' });
      } finally {
        await asset.dispose();
      }
    }
  );

  it('reports an HDR target inapplicable when the covering HDR Source fails Default alpha preservation', async () => {
    const base = wallpaper([
      png('source_alpha', 2560, 1440, true),
      hdrAvif('source_hdr', 2560, 1440),
    ]);
    const asset = harness(
      {
        ...base,
        inspections: {
          source_alpha: {
            status: 'inspected',
            facts: {
              range: 'sdr',
              gamut: 'srgb',
              depth: { kind: 'single', bits: 8 },
              alpha: 'binary',
            },
          },
          source_hdr: hdrInspected,
        },
      },
      {
        configuration: customTargets({
          w: 1920,
          h: 1080,
          format: 'inherit',
          range: 'hdr',
          gamut: 'inherit',
        }),
      }
    );
    try {
      await asset.run();
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'inapplicable',
        reason: 'no-qualified-path',
      });
    } finally {
      await asset.dispose();
    }
  });

  it('uses retained SDR facts instead of inspection-failed when a non-sdr reinspection fails', async () => {
    const asset = harness(
      wallpaper([hdrAvif('source_avif', 2560, 1440)], {
        status: 'failed',
        facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
      }),
      {
        configuration: customTargets({
          w: 1920,
          h: 1080,
          format: 'inherit',
          range: 'hdr',
          gamut: 'inherit',
        }),
      }
    );
    try {
      await asset.run();
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'inapplicable',
        reason: 'no-qualified-path',
      });
    } finally {
      await asset.dispose();
    }
  });

  it('reports HDR targets with coerced or composited transparency as unqualified when covered by an HDR Source', async () => {
    const base = hdrAvif('source_hdr', 2560, 1440);
    const alphaHdr = { ...base, facts: { ...base.facts, hasAlpha: true } };
    const asset = harness(
      wallpaper([alphaHdr], {
        status: 'inspected',
        facts: { range: 'hdr', gamut: 'p3', depth: { kind: 'single', bits: 10 }, alpha: 'binary' },
      }),
      {
        configuration: customTargets(
          {
            w: 1920,
            h: 1080,
            format: 'jpg',
            range: 'hdr',
            gamut: 'inherit',
            transparency: 'coerce',
          },
          {
            w: 1920,
            h: 1080,
            format: 'avif',
            range: 'hdr',
            gamut: 'inherit',
            transparency: '#ffffff',
          },
          {
            w: 1920,
            h: 1080,
            format: 'avif',
            range: 'hdr',
            gamut: 'inherit',
            transparency: 'coerce',
          }
        ),
      }
    );
    try {
      await asset.run();
      expect((await asset.report()).map(({ outcome }) => outcome)).toEqual([
        { kind: 'unqualified', reason: 'hdr' },
        { kind: 'unqualified', reason: 'hdr' },
        { kind: 'unqualified', reason: 'hdr' },
      ]);
    } finally {
      await asset.dispose();
    }
  });
});

describe('stored SDR precedence', capabilityTests, () => {
  it('serves a tone-mapped stored output unless the request requires SDR', async () => {
    const d = jpeg('d', 3840, 2160);
    const toneMapped = stored(
      '1',
      d,
      1920,
      1080,
      {},
      {
        provenance: { path: 'hdr-to-sdr', sdrPrecedence: 'derived', privacy: 'generated-output-1' },
      }
    );
    const h = delivery(reuseAsset([d], [toneMapped]));
    try {
      expect(await h.deliver({ w: 1920, range: 'inherit' }, { bytes: true })).toMatchObject({
        rendition: { materializedId: toneMapped.materializedId },
      });
      const sdr = await h.deliver({ w: 1920, range: 'sdr' }, { bytes: true });
      if (sdr.kind !== 'rendition') throw new Error('Expected rendition');
      expect(sdr.rendition.materializedId).toBeUndefined();
    } finally {
      await h.runtime.dispose();
    }
  });
});
