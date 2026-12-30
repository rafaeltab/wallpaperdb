import { describe, expect, it } from 'vitest';
import { originalOnlyDelivery } from './dsl/domain/assets.js';
import { buildProfile } from './dsl/domain/catalogue.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildProfilePublished,
  buildWallpaperPublished,
} from './dsl/domain/events.js';
import { gatewayDsl } from './dsl/index.js';
import { drivenAdapterIntegrationTests } from './tags.js';

const { openSearch } = gatewayDsl;
const occurrence = {
  source: 'wallpaperdb/color-extractor',
  id: 'colors-1',
  occurredAt: '2026-01-01T00:00:00.000Z',
};

const valid = buildAssetColorsMeasured('asset', 'source');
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

describe('Catalogue projection', drivenAdapterIntegrationTests, () => {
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
    await openSearch.withSearchServer(async (server, gateway) => {
      const outcome = await gateway.apply({ ...valid, ...invalid });
      expect(outcome).toEqual({ _tag: 'Rejected', reason: 'incompatible-color-measurements' });
      expect(server.events).toEqual([]);
    });
  });

  it('accepts a float32 quality that rounds just below its cutoff', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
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
      expect(await gateway.apply(event)).toEqual({ _tag: 'Completed' });
      expect(server.documentsIn('asset-colors')).toEqual([
        {
          assetId: event.assetId,
          sourceId: event.sourceId,
          measured: {
            revision: event.revision,
            descriptor: event.descriptor,
            provenance: event.provenance,
            occurrence: event.occurrence,
          },
        },
      ]);
    });
  });

  it('publishes validated measurements with their provenance and ignores replays', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const event = buildAssetColorsMeasured('asset', 'source');
      expect(await gateway.apply(event)).toEqual({ _tag: 'Completed' });
      expect(await gateway.apply(event)).toEqual({ _tag: 'Ignored' });
      expect(server.documentsIn('asset-colors')).toEqual([
        {
          assetId: event.assetId,
          sourceId: event.sourceId,
          measured: {
            revision: event.revision,
            descriptor: event.descriptor,
            provenance: event.provenance,
            occurrence: event.occurrence,
          },
        },
      ]);
    });
  });

  it('publishes quantized named strength while preserving its nonzero quality', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      const measured = buildAssetColorsMeasured('asset', 'source');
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
      expect(await gateway.apply(event)).toEqual({ _tag: 'Completed' });
      expect(server.documentsIn('asset-colors')).toEqual([
        {
          assetId: event.assetId,
          sourceId: event.sourceId,
          measured: {
            revision: event.revision,
            descriptor: event.descriptor,
            provenance: event.provenance,
            occurrence: event.occurrence,
          },
        },
      ]);
    });
  });

  it('joins a published Wallpaper with its Asset capabilities for discovery', async () => {
    await openSearch.withSearchServer(async (_server, gateway) => {
      const published = buildWallpaperPublished('wallpaper', {
        profileId: 'profile',
        assetId: 'asset',
        sourceId: 'source',
        source: occurrence.source,
        eventId: occurrence.id,
        occurredAt: occurrence.occurredAt,
      });
      expect(await gateway.apply(published)).toEqual({ _tag: 'Completed' });
      expect(await gateway.readWallpaper('wallpaper')).toBeNull();
      expect(
        await gateway.apply(buildAssetCapabilitiesAnnounced('asset', '1', originalOnlyDelivery))
      ).toEqual({ _tag: 'Completed' });
      expect(await gateway.readWallpaper('wallpaper')).toMatchObject({
        wallpaperId: 'wallpaper',
        profileId: 'profile',
        asset: { id: 'asset' },
      });
    });
  });

  it('propagates typed persistence unavailability', async () => {
    await openSearch.withSearchServer(async (server, gateway) => {
      server.failing.add('read');
      openSearch.expectUnavailable(
        await openSearch.apply(gateway, buildAssetColorsMeasured('asset', 'source'))
      );
    });
  });

  it('projects profile snapshots and ignores equal or older versions', async () => {
    await openSearch.withSearchServer(async (_server, gateway) => {
      const profile = buildProfile('profile', 'artist');
      const change = buildProfilePublished(profile, {
        source: occurrence.source,
        eventId: occurrence.id,
        occurredAt: occurrence.occurredAt,
      });
      expect(await gateway.apply(change)).toEqual({ _tag: 'Completed' });
      expect(await gateway.apply(change)).toEqual({ _tag: 'Ignored' });
      expect(await gateway.readProfile('profile')).toEqual(profile);
    });
  });
});
