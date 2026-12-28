import { Effect, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Catalogue,
  CatalogueRead,
  catalogueLayer,
  type RenditionFilter,
  type RenditionSelection,
  type SearchWallpapers,
} from '../../src/capabilities/catalogue/index.js';
import { signedCursorsLayer } from '../../src/cursors/index.js';
import {
  type AssetDeliveryCapabilities,
  originalOnlyDelivery,
  qualifiedDelivery,
} from '../dsl/domain/assets.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
import { acquireSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

type Output = AssetDeliveryCapabilities['capabilities'][number];

const converted = qualifiedDelivery.capabilities[0];
const delivering = (...outputs: Array<Partial<Output>>): AssetDeliveryCapabilities => ({
  ...qualifiedDelivery,
  capabilities: outputs.map((facts) => ({ ...converted, ...facts })),
});
type Size = readonly [width: number, height: number];
/** Each output can only be made from its own native sizes. */
const madeFrom = (
  ...outputs: Array<Partial<Output> & { sizes: Size[] }>
): AssetDeliveryCapabilities => {
  const nativeCoverage = outputs.flatMap(({ sizes }) =>
    sizes.map(([width, height]) => ({ width, height }))
  );
  let nativeIndex = 0;
  return {
    ...qualifiedDelivery,
    nativeCoverage,
    capabilities: outputs.map(({ sizes, ...facts }) => ({
      ...converted,
      ...facts,
      coverage: sizes.map(() => ({ nativeIndex: nativeIndex++, limitsIndex: 0 })),
    })),
  };
};
const shape = (width: number, height: number): RenditionFilter => ({
  coverage: { aspectRatio: { width, height } },
});
const preset = (width: number, height: number): RenditionFilter => ({
  coverage: { minWidth: width, minHeight: height, aspectRatio: { width, height } },
});
/** Only unchanged delivery can have unknown characteristics. */
const unknown = (facts: Partial<Output>): AssetDeliveryCapabilities => ({
  ...originalOnlyDelivery,
  capabilities: [
    { ...originalOnlyDelivery.capabilities[0], format: 'webp', range: 'sdr', ...facts },
  ],
});

describe('Rendition filter', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();

  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  async function list(
    scope: AliasedOpenSearchDsl,
    id: string,
    profileId: string,
    delivery: AssetDeliveryCapabilities
  ) {
    await scope.recordAll([
      buildWallpaperPublished(id, { profileId }),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', delivery),
    ]);
  }

  const catalogueOver = (scope: AliasedOpenSearchDsl) =>
    catalogueLayer().pipe(
      Layer.provide([
        Layer.succeed(CatalogueRead, scope.read),
        signedCursorsLayer({ secret: 'rendition-filter', expirationMs: 60_000 }),
      ])
    );

  async function page(scope: AliasedOpenSearchDsl, query: SearchWallpapers) {
    const outcome = await Effect.runPromise(
      Catalogue.use((catalogue) => catalogue.search(query)).pipe(
        Effect.provide(catalogueOver(scope))
      )
    );
    if (outcome._tag !== 'Found') throw new Error(`Search was ${outcome._tag}`);
    return {
      ids: outcome.value.wallpapers.map(({ wallpaperId }) => wallpaperId),
      ...outcome.value.pageInfo,
    };
  }

  const matching = async (
    scope: AliasedOpenSearchDsl,
    profileId: string,
    rendition?: RenditionFilter
  ) => (await page(scope, { profileId, rendition, first: 100 })).ids;

  it('requires every selected characteristic of one output', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const spread = 'spread';
    const together = 'together';
    await list(
      scope,
      spread,
      owner,
      delivering({ format: 'avif', motion: 'static' }, { format: 'webp', motion: 'animated' })
    );
    await list(scope, together, owner, delivering({ format: 'avif', motion: 'animated' }));
    expect(await matching(scope, owner, { format: 'avif' })).toEqual([spread, together]);
    expect(await matching(scope, owner, { motion: 'animated' })).toEqual([spread, together]);
    expect(await matching(scope, owner, { format: 'avif', motion: 'animated' })).toEqual([
      together,
    ]);
    expect(await matching(scope, owner, { format: 'webp', motion: 'static' })).toEqual([]);
  });

  it('matches a conversion that Asset can make and not one it cannot', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const convertible = 'convertible';
    const unchanged = 'unchanged';
    // Both have a PNG original. Only one can also become a WebP.
    await list(scope, convertible, owner, qualifiedDelivery);
    await list(scope, unchanged, owner, originalOnlyDelivery);
    expect(await matching(scope, owner, { format: 'webp' })).toEqual([convertible]);
    expect(await matching(scope, owner, { format: 'png' })).toEqual([convertible, unchanged]);
    expect(await matching(scope, owner, { format: 'avif' })).toEqual([]);
  });

  it.each<[string, Partial<Output>, RenditionFilter]>([
    ['motion', { motion: null }, { motion: 'static' }],
    ['range', { range: null }, { range: 'sdr' }],
    ['alpha', { alpha: null }, { transparency: 'opaque' }],
    ['alpha', { alpha: null }, { transparency: 'transparent' }],
  ])('excludes an unknown %s only from filters that need it', async (_fact, facts, needing) => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'unknown';
    await list(scope, id, owner, unknown(facts));
    expect(await matching(scope, owner, needing)).toEqual([]);
    expect(await matching(scope, owner, { format: 'webp', ...needing })).toEqual([]);
    expect(await matching(scope, owner, { format: 'webp' })).toEqual([id]);
    expect(await matching(scope, owner)).toEqual([id]);
    expect(await matching(scope, owner, {})).toEqual([id]);
    expect(await matching(scope, owner, { coverage: {} })).toEqual([id]);
  });

  it('finds binary and fractional alpha as transparent', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    for (const alpha of ['binary', 'fractional', 'opaque'] as const) {
      await list(scope, `alpha-${alpha}`, owner, delivering({ alpha }));
    }
    expect(await matching(scope, owner, { transparency: 'transparent' })).toEqual([
      'alpha-binary',
      'alpha-fractional',
    ]);
    expect(await matching(scope, owner, { transparency: 'opaque' })).toEqual(['alpha-opaque']);
  });

  it('separates HDR from SDR outputs', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const sdrOnly = 'sdr-only';
    const bothRanges = 'both-ranges';
    await list(scope, sdrOnly, owner, delivering({ range: 'sdr' }));
    await list(
      scope,
      bothRanges,
      owner,
      delivering({ range: 'sdr' }, { format: 'avif', range: 'hdr', gamut: 'rec2020' })
    );
    expect(await matching(scope, owner, { range: 'hdr' })).toEqual([bothRanges]);
    expect(await matching(scope, owner, { range: 'sdr' })).toEqual([bothRanges, sdrOnly]);
    expect(await matching(scope, owner, { range: 'hdr', format: 'webp' })).toEqual([]);
  });

  async function matchingSizes(filter: RenditionFilter, sizes: Size[]) {
    const scope = store.scoped();
    const owner = 'owner';
    for (const [width, height] of sizes) {
      await list(scope, `${width}x${height}`, owner, madeFrom({ sizes: [[width, height]] }));
    }
    return (await matching(scope, owner, filter)).sort();
  }

  it.each<[string, Size, Size[], Size[]]>([
    [
      '16:9',
      [16, 9],
      [
        [5040, 2700],
        [4800, 2835],
      ],
      [
        [5041, 2700],
        [4799, 2835],
      ],
    ],
    [
      '43:18',
      [43, 18],
      [
        [9030, 3600],
        [8600, 3780],
      ],
      [
        [9031, 3600],
        [8599, 3780],
      ],
    ],
    [
      '9:20',
      [9, 20],
      [
        [945, 2000],
        [900, 2100],
      ],
      [
        [946, 2000],
        [899, 2100],
      ],
    ],
    // As a float, the excluded size would round onto the edge.
    [
      '1366:768',
      [1366, 768],
      [
        [4781, 2560],
        [3415, 2016],
      ],
      [[9971, 5339]],
    ],
  ])(
    'includes a shape that is exactly 5%% wider or narrower than %s and nothing beyond',
    async (_name, [width, height], included, excluded) => {
      const sizes = [...excluded, ...included];
      expect(await matchingSizes(shape(width, height), sizes)).toEqual(
        included.map((size) => size.join('x')).sort()
      );
    }
  );

  it('requires the minimum width, the minimum height and the shape', async () => {
    const sizes: Size[] = [
      [3840, 2160],
      [1920, 1080],
      [1919, 1080],
      [1920, 1079],
      [4320, 7680],
    ];
    expect(await matchingSizes(preset(1920, 1080), sizes)).toEqual(['1920x1080', '3840x2160']);
  });

  it('finds a small original by its shape alone', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'small-phone';
    await list(scope, id, owner, madeFrom({ sizes: [[540, 960]] }));
    expect(await matching(scope, owner, shape(9, 16))).toEqual([id]);
    expect(await matching(scope, owner, preset(1080, 1920))).toEqual([]);
  });

  it('never takes the native size of one output for another', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'lent-size';
    const large = preset(1920, 1080);
    await list(
      scope,
      id,
      owner,
      madeFrom({ format: 'jpg', sizes: [[3840, 2160]] }, { format: 'avif', sizes: [[960, 540]] })
    );
    expect(await matching(scope, owner, large)).toEqual([id]);
    expect(await matching(scope, owner, { format: 'jpg', ...large })).toEqual([id]);
    expect(await matching(scope, owner, { format: 'avif', ...large })).toEqual([]);
    expect(await matching(scope, owner, { format: 'avif', ...shape(16, 9) })).toEqual([id]);
  });

  it('never combines the native sizes of one output', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'combined-size';
    const sizes: Size[] = [
      [2000, 500],
      [1000, 2000],
    ];
    await list(scope, id, owner, madeFrom({ sizes }));
    expect(await matching(scope, owner, { coverage: { minWidth: 1920 } })).toEqual([id]);
    expect(await matching(scope, owner, { coverage: { minHeight: 1080 } })).toEqual([id]);
    expect(await matching(scope, owner, { coverage: { minWidth: 1920, minHeight: 1080 } })).toEqual(
      []
    );
    expect(
      await matching(scope, owner, {
        coverage: { minHeight: 1080, aspectRatio: { width: 4, height: 1 } },
      })
    ).toEqual([]);
  });

  it('follows the newest snapshot', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const id = 'changing';
    await list(scope, id, owner, delivering({ format: 'avif' }));
    await scope.recordAll([
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', delivering({ format: 'gif' })),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', delivering({ format: 'avif' })),
    ]);
    expect(await matching(scope, owner, { format: 'gif' })).toEqual([id]);
    expect(await matching(scope, owner, { format: 'avif' })).toEqual([]);
  });

  it('pages through the matches in color order, within one contributor', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const other = 'other';
    const rendition: RenditionFilter = { format: 'avif', transparency: 'transparent' };
    const match = delivering({ format: 'avif', alpha: 'fractional' });
    const colored: Array<[string, string, AssetDeliveryCapabilities, string]> = [
      ['red-1', 'red', match, owner],
      ['red-2', 'red', match, owner],
      ['dark-1', 'dark-red', match, owner],
      ['dark-2', 'dark-red', match, owner],
      ['gray-1', 'neutral-gradient', match, owner],
      ['red-opaque', 'red', delivering({ format: 'avif', alpha: 'opaque' }), owner],
      ['red-elsewhere', 'red', match, other],
    ];
    for (const [id, color, delivery, profileId] of colored) {
      await list(scope, id, profileId, delivery);
      await scope.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { name: color }));
    }
    const query = {
      profileId: owner,
      rendition,
      color: { targets: [{ color: '#FF0000' }] },
    } satisfies SearchWallpapers;
    const all = await page(scope, { ...query, first: 10 });
    expect(all.ids).toEqual(['red-1', 'red-2', 'dark-1', 'dark-2', 'gray-1']);

    const pages: string[][] = [];
    let current = await page(scope, { ...query, first: 2 });
    pages.push(current.ids);
    while (current.hasNextPage) {
      current = await page(scope, { ...query, first: 2, after: current.endCursor ?? undefined });
      pages.push(current.ids);
    }
    expect(pages).toEqual([['red-1', 'red-2'], ['dark-1', 'dark-2'], ['gray-1']]);
    const back = await page(scope, { ...query, last: 2, before: current.startCursor ?? undefined });
    expect(back.ids).toEqual(['dark-1', 'dark-2']);
  });

  it('adds the filter to an index from before it, and to each Wallpaper once it changes', async () => {
    const scope = store.scoped();
    const id = 'earlier';
    const earlierIndex = scope.index('unfiltered-wallpapers');
    await list(scope, id, 'owner', qualifiedDelivery);

    const outputs = await store.createWallpaperIndexWithoutAssetOutputs(earlierIndex);
    expect(outputs.type).toBe('nested');
    const stored = await scope.readWallpaperSource(id);
    if (!stored) throw new Error('Expected stored wallpaper source');
    const { outputs: _added, ...asset } = stored.asset as Record<string, unknown>;
    await scope.indexWallpaperDocument(id, { ...stored, asset }, { index: earlierIndex });

    const upgraded = await acquireSearchFixture({ ...store.options, wallpaperIndex: earlierIndex });
    try {
      const added = await store.getIndexMapping(earlierIndex);
      expect(added.properties.asset.properties.outputs).toEqual(outputs);
      const { read, project } = scope.through(upgraded);
      const found = async (rendition?: RenditionSelection) =>
        (
          await Effect.runPromise(read.search({ size: 10, sortOrder: 'asc', rendition }))
        ).entries.map(({ wallpaper }) => wallpaper.wallpaperId);
      expect(await found()).toEqual([id]);
      expect(await found({ format: 'webp' })).toEqual([]);
      await Effect.runPromise(
        project.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', qualifiedDelivery))
      );
      expect(await found({ format: 'webp' })).toEqual([id]);
    } finally {
      await upgraded.dispose();
    }
  });
});
