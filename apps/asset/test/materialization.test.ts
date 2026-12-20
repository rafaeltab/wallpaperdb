import { createHash } from 'node:crypto';
import { Effect, Layer, ManagedRuntime } from 'effect';
import { describe, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import {
  makeMaterializationLayer,
  Materialization,
  MaterializationStore,
  type MaterializationConfiguration,
  type TargetReport,
} from '../src/capabilities/materialization/index.js';
import {
  initialRenditionLimits,
  initialReuseQualityGate,
  MaterializedBytes,
  MaterializedRecords,
  RenditionProcessor,
  resolveMaterialization,
  SourceFailure,
  SourceStore,
  type AcceptedSource,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type SourceInspection,
  type SourceState,
} from '../src/capabilities/sources/index.js';
import { materializationStoreContract } from './contracts/materialization-store.js';
import { authorityFixture } from './fixtures/authority.js';
import { controlledMaterializationStore } from './fixtures/controlled-materialization.js';
import {
  controlledMaterializedBytes,
  controlledRenditionProcessor,
  controlledSources,
} from './fixtures/controlled-sources.js';
import { capabilityTests } from './helpers/tags.js';

const configured = parseAuthority(authorityFixture()).materialization;
const inspected: SourceInspection = {
  status: 'inspected',
  facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
};

function jpeg(sourceId: string, width: number, height: number): AcceptedSource {
  return {
    sourceId,
    layout: 'asset-layout-1',
    facts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      width,
      height,
      byteLength: 100,
      digest: sourceId.padEnd(64, '0'),
      hasAlpha: false,
    },
  };
}

function wallpaper(
  sources: AcceptedSource[],
  inspection: SourceInspection = inspected
): SourceState {
  const defaultSourceId = sources[0]?.sourceId ?? null;
  return {
    asset: {
      id: 'asset_1',
      applicationId: 'wallpaper',
      assetType: 'wallpaper',
      owner: { namespace: 'clerk', subject: 'owner' },
    },
    sourceSetRevision: '1',
    deliveryRevision: '1',
    defaultSourceId,
    initialAnalysisSourceId: defaultSourceId,
    sources,
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: Object.fromEntries(sources.map((source) => [source.sourceId, inspection])),
    materialized: [],
  };
}

/** Processed output with facts that deliver the job exactly. */
function processed(job: RenditionProcessingJob): Effect.Effect<RenditionProcessingResult> {
  const payload = new TextEncoder().encode(`${job.sourceId}:${job.width}x${job.height}`);
  return Effect.succeed({
    kind: 'processed',
    facts: {
      width: job.width,
      height: job.height,
      format: job.format,
      mimeType: job.mimeType,
      byteLength: payload.byteLength,
      digest: createHash('sha256').update(payload).digest('hex'),
      motion: job.motion,
      range: job.range,
      gamut: job.gamut,
      depth: job.depth,
      alpha: job.alpha,
      orientation: 1,
    },
    bytes: (async function* () {
      yield payload;
    })(),
    close: () => Effect.void,
    closed: Effect.void,
  });
}

function harness(
  state: SourceState,
  options: {
    readonly configuration?: MaterializationConfiguration;
    readonly onProcess?: (
      job: RenditionProcessingJob,
      sources: ReturnType<typeof controlledSources>
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
    readonly recordFailures?: number;
    readonly refuseRecords?: 'conflict';
    /** Another Asset scheduled beside `state`. */
    readonly other?: SourceState;
  } = {}
) {
  const configuration = options.configuration ?? configured;
  const sources = controlledSources(state);
  const other = options.other && controlledSources(options.other);
  const owning = (assetId: string) => (other && assetId === other.state.asset.id ? other : sources);
  const bytes = controlledMaterializedBytes();
  const store = controlledMaterializationStore({ revision: () => configuration.revision });
  const jobs: RenditionProcessingJob[] = [];
  let recordFailures = options.recordFailures ?? 0;
  const processor = controlledRenditionProcessor({
    onProcess: (job) => {
      jobs.push(job);
      return options.onProcess ? options.onProcess(job, sources) : processed(job);
    },
  });
  store.schedule(state.asset.id);
  if (options.other) store.schedule(options.other.asset.id);
  const runtime = ManagedRuntime.make(
    makeMaterializationLayer(configuration).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(MaterializationStore, store.port),
          Layer.succeed(SourceStore, {
            ...sources.port,
            transact: (assetId, ...rest) => owning(assetId).port.transact(assetId, ...rest),
          }),
          Layer.succeed(MaterializedRecords, {
            record: (assetId, rendition) =>
              recordFailures-- > 0
                ? Effect.fail(new SourceFailure({ operation: 'record', cause: 'lost' }))
                : options.refuseRecords
                  ? Effect.succeed(options.refuseRecords)
                  : owning(assetId).records.record(assetId, rendition),
          }),
          Layer.succeed(MaterializedBytes, bytes),
          Layer.succeed(RenditionProcessor, processor)
        )
      )
    )
  );
  return {
    jobs,
    bytes,
    store,
    sources,
    run: () => runtime.runPromise(Materialization.use((port) => port.run(1))),
    report: (assetId = state.asset.id) =>
      runtime.runPromise(Materialization.use((port) => port.report(assetId))),
    dispose: () => runtime.dispose(),
  };
}

const request = (identity: string): Record<string, unknown> => JSON.parse(identity);
const summary = (reports: readonly TargetReport[]) =>
  reports.map(({ target, outcome }) => {
    const { width, height, range } = request(target);
    const detail = 'reason' in outcome ? outcome.reason : outcome.kind;
    return `${width}x${height} ${range}: ${outcome.kind}${detail === outcome.kind ? '' : ` (${detail})`}`;
  });

function customTargets(...entries: Record<string, unknown>[]): MaterializationConfiguration {
  const resolved = resolveMaterialization({
    types: { wallpaper: entries },
    limits: initialRenditionLimits,
    reuse: initialReuseQualityGate,
  });
  if (resolved.kind === 'invalid') throw new Error(resolved.reason);
  return { revision: 'custom', targets: resolved.targets };
}

materializationStoreContract(capabilityTests, async () => {
  let skew = 0;
  const store = controlledMaterializationStore({
    revision: () => 'revision-a',
    now: () => Date.now() + skew,
  });
  return {
    port: store.port,
    schedule: async (assetId) => store.schedule(assetId),
    expireLease: async () => {
      skew += 30001;
    },
    revision: 'revision-a',
    close: async () => undefined,
  };
});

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
          ].map((size) => `${size} sdr: inapplicable (no-full-frame-source)`),
          ...[
            '3840x2160',
            '2560x1440',
            '1920x1080',
            '1600x900',
            '1280x720',
            '5120x2160',
            '3440x1440',
            '2560x1080',
            '1440x3200',
            '1080x2400',
            '1080x1920',
            '720x1280',
          ].map((size) => `${size} hdr: unqualified (hdr)`),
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

  it('never stores an encoding outside the stored profile', async () => {
    const asset = harness(wallpaper([jpeg('source_a', 2560, 1440)]), {
      configuration: customTargets(
        { w: 1280, h: 720, format: 'avif', range: 'sdr', gamut: 'srgb' },
        { w: 1280, h: 720, format: 'webp', range: 'sdr', gamut: 'srgb' }
      ),
    });
    try {
      await asset.run();
      expect(
        (await asset.report()).map(({ target, outcome }) => [request(target).format, outcome])
      ).toEqual([
        ['avif', { kind: 'unqualified', reason: 'encoding' }],
        ['webp', expect.objectContaining({ kind: 'materialized', sourceId: 'source_a' })],
      ]);
      expect(asset.jobs.map((job) => job.format)).toEqual(['webp']);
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
});
