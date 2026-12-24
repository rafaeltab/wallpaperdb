import { Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { measuredAsset, measuredColors } from './helpers/colors.js';
import {
  ProjectCatalogue,
  projectionLayer,
  ProjectionStore,
  ProjectionUnavailable,
  type ProjectionChange,
  type ProjectionWrite,
} from '../src/capabilities/projection/index.js';
import { capabilityTests } from './helpers/tags.js';

class ControlledProjection implements ProjectionStore {
  readonly changes: ProjectionChange[] = [];
  constructor(
    private readonly result: ProjectionWrite | ProjectionUnavailable = { _tag: 'Applied' }
  ) {}
  apply = Effect.fn('test.projection.apply')(function* (
    this: ControlledProjection,
    change: ProjectionChange
  ) {
    if (this.result._tag === 'ProjectionUnavailable') return yield* this.result;
    this.changes.push(change);
    return this.result;
  });
}
function layer(store: ProjectionStore) {
  return projectionLayer.pipe(Layer.provide(Layer.succeed(ProjectionStore, store)));
}
const occurrence = {
  source: 'wallpaperdb/color-extractor',
  id: 'colors-1',
  occurredAt: '2026-01-01T00:00:00.000Z',
};

const valid = measuredColors('wallpaper');
// The frozen red descriptor measures anchor 4 at every cutoff; anchor 0 is unmeasured.
const measuredAnchor = 4;
const strictest = valid.descriptor.layers.length - 1;

type MeasuredLayer = (typeof valid.descriptor.layers)[number];

function withLayer(level: number, change: (layer: MeasuredLayer) => Partial<MeasuredLayer>) {
  return {
    descriptor: {
      ...valid.descriptor,
      layers: valid.descriptor.layers.map((layer, index) =>
        index === level ? { ...layer, ...change(layer) } : layer
      ),
    },
  };
}
function withAnchor({
  level,
  anchor,
  coverage,
  quality,
}: {
  level: number;
  anchor: number;
  coverage: number;
  quality: number;
}) {
  return withLayer(level, (layer) => ({
    coverage: layer.coverage.map((value, index) => (index === anchor ? coverage : value)),
    quality: layer.quality.map((value, index) => (index === anchor ? quality : value)),
  }));
}
function withNamed(named: Record<string, { coverage: number; quality: number }>) {
  return { descriptor: { ...valid.descriptor, named: { ...valid.descriptor.named, ...named } } };
}
function withoutRed(replacement: Record<string, { coverage: number; quality: number }>) {
  const { red: _red, ...named } = valid.descriptor.named;
  return { descriptor: { ...valid.descriptor, named: { ...named, ...replacement } } };
}

describe('Catalogue projection', capabilityTests, () => {
  it.each([
    ['an unsupported version', { descriptor: { ...valid.descriptor, version: 'unsupported' } }],
    ['no layers', { descriptor: { ...valid.descriptor, layers: [] } }],
    ['another sample count', { descriptor: { ...valid.descriptor, sampleCount: 1 } }],
    ['no named features', { descriptor: { ...valid.descriptor, named: {} } }],
    ['an additional named feature', withNamed({ crimson: { coverage: 0, quality: 0 } })],
    [
      'an unknown named feature in place of a required one',
      withoutRed({ crimson: valid.descriptor.named.red }),
    ],
    ['a fractional named coverage', withNamed({ red: { coverage: 0.5, quality: 1 } })],
    ['a negative named coverage', withNamed({ red: { coverage: -1, quality: 1 } })],
    ['a named coverage above the whole image', withNamed({ red: { coverage: 10001, quality: 1 } })],
    ['a negative named quality', withNamed({ red: { coverage: 10000, quality: -0.5 } })],
    ['a named quality above one', withNamed({ red: { coverage: 10000, quality: 1.5 } })],
    ['a named quality wider than float32', withNamed({ red: { coverage: 10000, quality: 0.7 } })],
    ['a stricter cutoff on the first layer', withLayer(0, () => ({ cutoff: 0.25 }))],
    ['a weaker cutoff on the strictest layer', withLayer(strictest, () => ({ cutoff: 0.75 }))],
    ['an empty coverage layer', withLayer(0, () => ({ coverage: [] }))],
    [
      'a coverage layer missing its last anchor',
      withLayer(strictest, (layer) => ({ coverage: layer.coverage.slice(0, -1) })),
    ],
    ['an empty quality layer', withLayer(0, () => ({ quality: [] }))],
    [
      'a quality layer with an extra anchor',
      withLayer(strictest, (layer) => ({ quality: [...layer.quality, 0] })),
    ],
    ['a negative layer coverage', withAnchor({ level: 0, anchor: 0, coverage: -1, quality: 0 })],
    [
      'a layer quality that is not a number',
      withAnchor({ level: 0, anchor: 0, coverage: 0, quality: Number.NaN }),
    ],
    [
      'a layer quality wider than float32',
      withAnchor({ level: 0, anchor: measuredAnchor, coverage: 10000, quality: 0.123 }),
    ],
    ['quality without coverage', withAnchor({ level: 0, anchor: 0, coverage: 0, quality: 1 })],
    [
      'coverage that grows at a stricter cutoff',
      withAnchor({ level: strictest, anchor: 0, coverage: 100, quality: 1 }),
    ],
    [
      'coverage whose quality misses its cutoff',
      withAnchor({ level: strictest, anchor: measuredAnchor, coverage: 10000, quality: 0.5 }),
    ],
    ['another original', { original: { owner: 'ingestor' as const, id: 'another-wallpaper' } }],
    ['another anchor bank', { provenance: { ...valid.provenance, anchorsSha256: 'unsupported' } }],
    [
      'another reference commit',
      { provenance: { ...valid.provenance, referenceCommit: 'unsupported' } },
    ],
    [
      'an original hash longer than SHA-256',
      { provenance: { ...valid.provenance, originalSha256: 'a'.repeat(65) } },
    ],
  ])('rejects %s without changing persistence', async (_name, invalid) => {
    const store = new ControlledProjection();
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record({ ...valid, ...invalid })).pipe(
        Effect.provide(layer(store))
      )
    );
    expect(outcome).toEqual({ _tag: 'Rejected', reason: 'incompatible-color-measurements' });
    expect(store.changes).toEqual([]);
  });
  it('rejects Asset colors from another algorithm revision without changing persistence', async () => {
    const store = new ControlledProjection();
    const measured = measuredAsset('asset', 'source');
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) =>
        projection.record({
          ...measured,
          descriptor: { ...measured.descriptor, version: 'unsupported' },
        })
      ).pipe(Effect.provide(layer(store)))
    );
    expect(outcome).toEqual({ _tag: 'Rejected', reason: 'incompatible-color-measurements' });
    expect(store.changes).toEqual([]);
  });
  it('accepts a float32 quality that rounds just below its cutoff', async () => {
    const store = new ControlledProjection();
    // The extractor emits float32 qualities, and float32 0.9 is below the cutoff 0.9.
    const event = {
      ...valid,
      ...withAnchor({
        level: strictest,
        anchor: measuredAnchor,
        coverage: 10000,
        quality: Math.fround(0.9),
      }),
    };
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record(event)).pipe(
        Effect.provide(layer(store))
      )
    );
    expect(outcome).toEqual({ _tag: 'Completed' });
    expect(store.changes).toEqual([event]);
  });
  it('publishes validated measurements with their provenance for complete atomic indexing', async () => {
    const store = new ControlledProjection();
    const event = measuredColors('wallpaper');
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record(event)).pipe(
        Effect.provide(layer(store))
      )
    );
    expect(outcome).toEqual({ _tag: 'Completed' });
    expect(store.changes).toEqual([event]);
  });
  it('publishes quantized named strength while preserving its nonzero quality', async () => {
    const store = new ControlledProjection();
    const measured = measuredColors('wallpaper');
    // Frozen corpus-features: hue counts [1366 x 4, 1365 x 8] round strength to 0 bp, quality 1.
    const event = {
      ...measured,
      descriptor: {
        ...measured.descriptor,
        named: {
          ...measured.descriptor.named,
          monochromatic: { coverage: 0, quality: 1 },
        },
      },
    };
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record(event)).pipe(
        Effect.provide(layer(store))
      )
    );
    expect(outcome).toEqual({ _tag: 'Completed' });
    expect(store.changes).toEqual([event]);
  });
  it('preserves occurrence identity and creates a deterministic upload snapshot', async () => {
    const store = new ControlledProjection();
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) =>
        projection.record({
          _tag: 'WallpaperUploaded',
          occurrence,
          wallpaperId: 'wallpaper',
          profileId: 'profile',
          uploadedAt: occurrence.occurredAt,
        })
      ).pipe(Effect.provide(layer(store)))
    );
    expect(outcome).toEqual({ _tag: 'Completed' });
    expect(store.changes).toEqual([
      {
        _tag: 'WallpaperUploaded',
        occurrence,
        wallpaperId: 'wallpaper',
        profileId: 'profile',
        uploadedAt: occurrence.occurredAt,
      },
    ]);
  });
  it('propagates typed persistence unavailability', async () => {
    const unavailable = new ProjectionUnavailable({ cause: 'controlled outage' });
    const outcome = await Effect.runPromise(
      ProjectCatalogue.use((projection) => projection.record(measuredColors('wallpaper'))).pipe(
        Effect.flip,
        Effect.provide(layer(new ControlledProjection(unavailable)))
      )
    );
    expect(outcome).toBe(unavailable);
  });
  it.each([
    { write: { _tag: 'Unchanged' }, outcome: { _tag: 'Ignored' } },
    { write: { _tag: 'Rejected' }, outcome: { _tag: 'Rejected', reason: 'invalid-projection' } },
  ] satisfies Array<{
    write: ProjectionWrite;
    outcome: object;
  }>)('translates persistence result $write._tag', async ({ write, outcome }) => {
    expect(
      await Effect.runPromise(
        ProjectCatalogue.use((projection) =>
          projection.record({
            _tag: 'WallpaperUploaded',
            occurrence,
            wallpaperId: 'wallpaper',
            profileId: 'profile',
            uploadedAt: occurrence.occurredAt,
          })
        ).pipe(Effect.provide(layer(new ControlledProjection(write))))
      )
    ).toEqual(outcome);
  });
  it('publishes variant and profile snapshots through the transactional port', async () => {
    const store = new ControlledProjection();
    const variant = {
      width: 1920,
      height: 1080,
      aspectRatio: 1920 / 1080,
      format: 'webp',
      fileSizeBytes: 100,
      createdAt: occurrence.occurredAt,
    };
    const profile = {
      id: 'profile',
      handle: 'artist',
      displayName: 'Artist',
      biographyMarkdown: '',
      pictureAssetId: null,
      version: 1,
      claimGeneration: 1,
      createdAt: occurrence.occurredAt,
      updatedAt: occurrence.occurredAt,
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const projection = yield* ProjectCatalogue;
        expect(
          yield* projection.record({
            _tag: 'VariantAvailable',
            occurrence,
            wallpaperId: 'wallpaper',
            variant,
          })
        ).toEqual({ _tag: 'Completed' });
        expect(yield* projection.record({ _tag: 'ProfilePublished', occurrence, profile })).toEqual(
          { _tag: 'Completed' }
        );
      }).pipe(Effect.provide(layer(store)))
    );
    expect(store.changes).toEqual([
      { _tag: 'VariantAvailable', occurrence, wallpaperId: 'wallpaper', variant },
      { _tag: 'ProfilePublished', occurrence, profile },
    ]);
  });
});
