import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  customTargets,
  harness,
  hdrAvif,
  hdrInspected,
  jpeg,
  summary,
  wallpaper,
} from './fixtures/materialization-harness.js';
import { processed } from './fixtures/materialized.js';
import { SourceFailure } from '../src/capabilities/sources/index.js';
import { capabilityTests } from './helpers/tags.js';

describe('materialization of configured targets', capabilityTests, () => {
  it('stores every applicable SDR target and reports the rest with a reason', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]));
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(summary(await asset.report()).sort()).toEqual(
        [
          '1280x720 sdr: materialized',
          '1600x900 sdr: materialized',
          '1920x1080 sdr: materialized',
          // Exact no-ops: the Source is already the target.
          '2560x1440 sdr: source',
          'inheritxinherit sdr: source',
          ...[
            '3840x2160',
            '5120x2160',
            '3440x1440',
            '2560x1080',
            '1440x3200',
            '1080x2400',
            '1080x1920',
            '720x1280',
          ].flatMap((size) => [
            `${size} sdr: inapplicable (no-full-frame-source)`,
            `${size} hdr: inapplicable (no-full-frame-source)`,
          ]),
          ...['2560x1440', '1920x1080', '1600x900', '1280x720'].map(
            (size) => `${size} hdr: inapplicable (no-qualified-path)`
          ),
        ].sort()
      );
      expect(
        [...asset.jobs]
          .sort((a, b) => b.width - a.width)
          .map(({ width, height, format, framing, storedProfile, sourceId }) => ({
            width,
            height,
            format,
            framing,
            storedProfile,
            sourceId,
          }))
      ).toEqual(
        [
          [1920, 1080],
          [1600, 900],
          [1280, 720],
        ].map(([width, height]) => ({
          width,
          height,
          format: 'jpg',
          framing: 'proportional',
          storedProfile: 'sdr-hq-1',
          sourceId: 'source_a',
        }))
      );
      // Only generated targets are stored; no-ops create no file.
      expect(asset.bytes.objects.size).toBe(3);
    } finally {
      await asset.dispose();
    }
  });

  it('records authored-SDR provenance and private output with each stored target', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }),
    });
    try {
      await asset.run();
      const state = await Effect.runPromise(
        asset.sources.port.transact(
          'asset_1',
          null,
          (current) => ({ state: null, result: current }),
          {
            includeMaterialized: true,
          }
        )
      );
      expect(state?.materialized?.map((item) => item.provenance)).toEqual([
        { path: 'sdr-resize', sdrPrecedence: 'authored-sdr', privacy: 'generated-output-1' },
      ]);
    } finally {
      await asset.dispose();
    }
  });

  it('rejects a conflicting result for an existing identity and quarantines', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }),
      refuseRecords: 'conflict',
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(summary(await asset.report())).toEqual(['1280x720 sdr: failed (identity-conflict)']);
      // The unrecorded output stays pending until its Source retires and cleanup fences it.
      expect(await asset.pendingWrites()).toHaveLength(1);
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
    } finally {
      await asset.dispose();
    }
  });

  it('applies the one-pixel correction to an explicit target without cropping', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 1921, 1081)]), {
      configuration: customTargets({ w: 1920, h: 1080, range: 'sdr', gamut: 'srgb' }),
    });
    try {
      await asset.run();
      expect(asset.jobs).toMatchObject([
        { width: 1920, height: 1080, contentWidth: 1920, contentHeight: 1080 },
      ]);
      expect((await asset.report())[0]?.outcome.kind).toBe('materialized');
    } finally {
      await asset.dispose();
    }
  });

  it('replays identical plans under the same identity without generating again', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]));
    try {
      await asset.run();
      const first = await asset.report();
      asset.store.schedule('asset_1');
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(await asset.report()).toEqual(first);
      expect(asset.jobs).toHaveLength(3);
      const identities = first.flatMap(({ outcome }) =>
        outcome.kind === 'materialized' ? [outcome.materializedId] : []
      );
      expect(new Set(identities).size).toBe(3);
      expect(identities.every((id) => /^[a-f0-9]{64}$/.test(id))).toBe(true);
    } finally {
      await asset.dispose();
    }
  });

  it('gives a different Source the same targets under different identities', async () => {
    const identities = async (sourceId: string) => {
      const asset = harness(wallpaper([jpeg(sourceId, 2560, 1440)]));
      try {
        await asset.run();
        return (await asset.report()).flatMap(({ outcome }) =>
          outcome.kind === 'materialized' ? [outcome.materializedId] : []
        );
      } finally {
        await asset.dispose();
      }
    };
    const [a, again, b] = [
      await identities('source_a'),
      await identities('source_a'),
      await identities('source_b'),
    ];
    expect(again).toEqual(a);
    expect(b.filter((id) => a.includes(id))).toEqual([]);
  });

  it('fences output whose Source is withdrawn before its record, so it never becomes eligible', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440), jpeg('source_b', 1920, 1080)]), {
      configuration: customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }),
      onProcess: (job, sources) =>
        sources.port
          .transact('asset_1', null, (state) => {
            if (!state) throw new Error('Missing Asset');
            state.sources = state.sources.filter((source) => source.sourceId !== job.sourceId);
            state.defaultSourceId = state.sources[0]?.sourceId ?? null;
            return { state, result: undefined };
          })
          .pipe(Effect.andThen(processed(job)), Effect.orDie),
    });
    try {
      await asset.run();
      // The smallest adequate Source supplies the target.
      expect(asset.jobs.map((job) => job.sourceId)).toEqual(['source_b']);
      expect((await asset.report())[0]?.outcome).toEqual({
        kind: 'inapplicable',
        reason: 'source-withdrawn',
      });
      expect(asset.bytes.objects.size).toBe(0);
    } finally {
      await asset.dispose();
    }
  });

  it('fences bytes left by an interrupted commit once their Source is withdrawn', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440), jpeg('source_b', 1920, 1080)]), {
      configuration: customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }),
      recordFailures: 1,
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(asset.bytes.objects.size).toBe(1);
      await Effect.runPromise(
        asset.sources.port.transact('asset_1', null, (state) => {
          if (!state) throw new Error('Missing Asset');
          state.sources = state.sources.filter((source) => source.sourceId !== 'source_b');
          return { state, result: undefined };
        })
      );
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect([...asset.bytes.objects.keys()]).toEqual([
        expect.stringMatching(/^asset_1\/[a-f0-9]{64}$/),
      ]);
      expect(asset.jobs.map((job) => job.sourceId)).toEqual(['source_b', 'source_a']);
      expect(await asset.pendingWrites()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it.each([
    ['uninspectable', 'source-uninspectable'],
    ['failed', 'inspection-failed'],
  ] as const)('reports a target inapplicable when its Source is %s', async (status, reason) => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)], { status, facts: null }), {
      configuration: customTargets({ w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect((await asset.report())[0]?.outcome).toEqual({ kind: 'inapplicable', reason });
      expect(asset.jobs).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('waits for pending inspection without generating or spending an attempt', async () => {
    const asset = harness(
      wallpaper([jpeg('source_a', 2560, 1440)], { status: 'pending', facts: null })
    );
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
      expect(asset.jobs).toEqual([]);
      expect(await asset.report()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('fails an oversized output without lowering it and quarantines at once', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      onProcess: (job) =>
        job.width === 1920 ? Effect.succeed({ kind: 'output-limit-exceeded' }) : processed(job),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      const failed = (await asset.report()).filter(({ outcome }) => outcome.kind === 'failed');
      expect(summary(failed)).toEqual(['1920x1080 sdr: failed (output-limit-exceeded)']);
      expect(asset.jobs.filter((job) => job.width === 1920)).toHaveLength(1);
      expect(asset.bytes.objects.size).toBe(2);
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
      const alerts = await Effect.runPromise(asset.store.port.pendingAlerts(['wallpaper']));
      expect(alerts.alerts.map((alert) => alert.assetId)).toEqual(['asset_1']);
    } finally {
      await asset.dispose();
    }
  });

  it('keeps materializing other targets and Assets when one target fails terminally', async () => {
    const configuration = customTargets(
      { w: 1920, h: 1080, range: 'sdr', gamut: 'srgb' },
      { w: 1280, h: 720, range: 'sdr', gamut: 'srgb' }
    );
    const first = wallpaper([jpeg('source_a', 2560, 1440)]);
    const second = wallpaper([jpeg('source_b', 2560, 1440)]);
    const asset = harness(first, {
      configuration,
      other: { ...second, asset: { ...second.asset, id: 'asset_2' } },
      onProcess: (job) =>
        job.assetId === 'asset_1' && job.width === 1920
          ? Effect.succeed({ kind: 'output-limit-exceeded' })
          : processed(job),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(summary(await asset.report())).toEqual([
        '1920x1080 sdr: failed (output-limit-exceeded)',
        '1280x720 sdr: materialized',
      ]);
      expect(summary(await asset.report('asset_2'))).toEqual([
        '1920x1080 sdr: materialized',
        '1280x720 sdr: materialized',
      ]);
      const alerts = await Effect.runPromise(asset.store.port.pendingAlerts(['wallpaper']));
      expect(alerts.alerts.map((alert) => alert.assetId)).toEqual(['asset_1']);
    } finally {
      await asset.dispose();
    }
  });

  it('rejects a staged output stream that yields more bytes than maxOutputBytes without writing', async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      onProcess: (job) =>
        job.width === 1600
          ? Effect.succeed({
              kind: 'processed',
              facts: {
                width: job.width,
                height: job.height,
                format: job.format,
                mimeType: job.mimeType,
                byteLength: 1024,
                digest: '0'.repeat(64),
                motion: job.motion,
                range: job.range,
                gamut: job.gamut,
                depth: job.depth,
                alpha: job.alpha,
                orientation: 1,
              },
              bytes: (async function* () {
                for (let count = 0; count < 65; count++) yield chunk;
              })(),
              close: () => Effect.void,
              closed: Effect.void,
            })
          : processed(job),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(asset.bytes.objects.size).toBe(2);
    } finally {
      await asset.dispose();
    }
  });

  it('retries a failing target a finite number of times while the others stay stored', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      onProcess: (job) =>
        job.width === 1600
          ? Effect.fail(new SourceFailure({ operation: 'resize-rendition', cause: 'crash' }))
          : processed(job),
    });
    try {
      for (let attempt = 0; attempt < 3; attempt++)
        expect(await asset.run()).toEqual({ completed: 0, failed: 1 });
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
      expect(asset.jobs.filter((job) => job.width === 1600)).toHaveLength(3);
      expect(asset.jobs.filter((job) => job.width !== 1600)).toHaveLength(2);
      expect(
        summary((await asset.report()).filter(({ outcome }) => outcome.kind !== 'source'))
      ).toContain('1600x900 sdr: failed (processing)');
      expect(asset.bytes.objects.size).toBe(2);
      const alerts = await Effect.runPromise(asset.store.port.pendingAlerts(['wallpaper']));
      expect(alerts.alerts.map((alert) => alert.assetId)).toEqual(['asset_1']);
    } finally {
      await asset.dispose();
    }
  });

  it('reports HDR targets unqualified only when an accepted HDR Source covers them', async () => {
    const base = wallpaper([jpeg('source_sdr', 2560, 1440), hdrAvif('source_hdr', 1920, 1080)]);
    const hdr = { format: 'inherit', range: 'hdr', gamut: 'inherit' };
    const asset = harness(
      { ...base, inspections: { ...base.inspections, source_hdr: hdrInspected } },
      {
        configuration: customTargets(
          { w: 3840, h: 2160, ...hdr },
          { w: 2560, h: 1440, ...hdr },
          { w: 1920, h: 1080, ...hdr },
          { w: 1280, h: 720, ...hdr },
          { w: 1080, h: 1920, ...hdr }
        ),
      }
    );
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      expect(summary(await asset.report()).sort()).toEqual([
        '1080x1920 hdr: inapplicable (no-full-frame-source)',
        '1280x720 hdr: unqualified (hdr)',
        '1920x1080 hdr: source',
        '2560x1440 hdr: inapplicable (no-qualified-path)',
        '3840x2160 hdr: inapplicable (no-full-frame-source)',
      ]);
      expect(asset.jobs).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('waits for pending inspection before deciding HDR targets', async () => {
    const asset = harness(
      wallpaper([hdrAvif('source_hdr', 2560, 1440)], { status: 'pending', facts: null }),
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
      expect(await asset.run()).toEqual({ completed: 0, failed: 0 });
      expect(await asset.report()).toEqual([]);
    } finally {
      await asset.dispose();
    }
  });

  it('keeps only the native-size SDR no-op for a Source below 720p', async () => {
    const asset = harness(wallpaper([jpeg('source_small', 640, 360)]));
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      const reports = await asset.report();
      expect(reports.filter(({ outcome }) => outcome.kind !== 'inapplicable')).toEqual([
        {
          target: expect.stringContaining('"height":"inherit"'),
          outcome: { kind: 'source', sourceId: 'source_small' },
        },
      ]);
      expect(reports.filter(({ outcome }) => outcome.kind === 'inapplicable')).toHaveLength(24);
      expect(asset.jobs).toEqual([]);
      expect(asset.bytes.objects.size).toBe(0);
    } finally {
      await asset.dispose();
    }
  });

  it('prefers smaller authored SDR for inheritxinherit without giving it HDR coverage', async () => {
    const base = wallpaper([hdrAvif('source_hdr', 3840, 2160), jpeg('source_sdr', 1920, 1080)]);
    const sdr = { format: 'inherit', range: 'sdr', gamut: 'srgb' };
    const asset = harness(
      { ...base, inspections: { ...base.inspections, source_hdr: hdrInspected } },
      {
        configuration: customTargets(
          { w: 'inherit', h: 'inherit', ...sdr },
          { w: 2560, h: 1440, ...sdr },
          { w: 1280, h: 720, ...sdr }
        ),
      }
    );
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      const reports = await asset.report();
      const byWidth = (w: number | 'inherit') =>
        reports.find(({ target }) => JSON.parse(target).width === w)?.outcome;
      expect(byWidth('inherit')).toEqual({ kind: 'source', sourceId: 'source_sdr' });
      expect(byWidth(2560)).toEqual({ kind: 'inapplicable', reason: 'no-qualified-path' });
      expect(byWidth(1280)).toMatchObject({ kind: 'materialized', sourceId: 'source_sdr' });
    } finally {
      await asset.dispose();
    }
  });

  it('treats no-effect fit/padding as padding-free and rejects mismatched-aspect fit', async () => {
    const sdr = { range: 'sdr', gamut: 'srgb' };
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets(
        { w: 2560, h: 1440, ...sdr, fit: 'contain', padding: '#000000' },
        { w: 1280, h: 720, ...sdr, fit: 'contain', padding: '#000000' },
        { w: 1280, h: 720, ...sdr },
        { w: 1280, h: 1280, ...sdr, fit: 'contain', padding: '#000000' },
        { w: 1280, h: 1280, ...sdr, fit: 'cover' }
      ),
    });
    try {
      expect(await asset.run()).toEqual({ completed: 1, failed: 0 });
      const reports = await asset.report();
      const match = (predicate: (req: Record<string, unknown>) => boolean) =>
        reports.find(({ target }) => predicate(JSON.parse(target)))?.outcome;
      expect(match((r) => r.width === 2560)).toEqual({ kind: 'source', sourceId: 'source_a' });
      const padded = match((r) => r.width === 1280 && r.height === 720 && r.fit === 'contain');
      expect(padded).toMatchObject({ kind: 'materialized', sourceId: 'source_a' });
      expect(padded).toEqual(
        match((r) => r.width === 1280 && r.height === 720 && r.fit === 'none')
      );
      expect(asset.bytes.objects.size).toBe(1);
      expect(asset.jobs.every((job) => job.padding === undefined)).toBe(true);
      expect(match((r) => r.height === 1280 && r.fit === 'contain')).toEqual({
        kind: 'inapplicable',
        reason: 'no-full-frame-source',
      });
      expect(match((r) => r.height === 1280 && r.fit === 'cover')).toEqual({
        kind: 'inapplicable',
        reason: 'no-full-frame-source',
      });
    } finally {
      await asset.dispose();
    }
  });
});
