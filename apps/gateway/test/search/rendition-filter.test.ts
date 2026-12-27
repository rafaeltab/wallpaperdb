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
import { openSearchDsl } from '../dsl/opensearch.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import { acquireSearchFixture } from '../search-fixture.js';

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
  const store = openSearchDsl.live();
  let catalogue: Catalogue;

  beforeAll(async () => {
    await store.connect();
    catalogue = await Effect.runPromise(
      Effect.service(Catalogue).pipe(
        Effect.provide(
          catalogueLayer().pipe(
            Layer.provide([
              Layer.succeed(CatalogueRead, store.fixture.adapter.read),
              signedCursorsLayer({ secret: 'rendition-filter', expirationMs: 60_000 }),
            ])
          )
        )
      )
    );
  }, openSearchDsl.setupTimeout);

  afterAll(() => store.disconnect());

  async function list(id: string, profileId: string, delivery: AssetDeliveryCapabilities) {
    await store.recordAll([
      buildWallpaperPublished(id, { profileId }),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', delivery),
    ]);
  }

  async function page(query: SearchWallpapers) {
    const outcome = await Effect.runPromise(catalogue.search(query));
    if (outcome._tag !== 'Found') throw new Error(`Search was ${outcome._tag}`);
    return {
      ids: outcome.value.wallpapers.map(({ wallpaperId }) => wallpaperId),
      ...outcome.value.pageInfo,
    };
  }

  const matching = async (profileId: string, rendition?: RenditionFilter) =>
    (await page({ profileId, rendition, first: 100 })).ids;

  it('requires every selected characteristic of one output', async () => {
    const owner = 'joint';
    await list(
      'spread',
      owner,
      delivering({ format: 'avif', motion: 'static' }, { format: 'webp', motion: 'animated' })
    );
    await list('together', owner, delivering({ format: 'avif', motion: 'animated' }));
    expect(await matching(owner, { format: 'avif' })).toEqual(['spread', 'together']);
    expect(await matching(owner, { motion: 'animated' })).toEqual(['spread', 'together']);
    expect(await matching(owner, { format: 'avif', motion: 'animated' })).toEqual(['together']);
    expect(await matching(owner, { format: 'webp', motion: 'static' })).toEqual([]);
  });

  it('matches a conversion that Asset can make and not one it cannot', async () => {
    const owner = 'conversion';
    // Both have a PNG original. Only one can also become a WebP.
    await list('convertible', owner, qualifiedDelivery);
    await list('unchanged', owner, originalOnlyDelivery);
    expect(await matching(owner, { format: 'webp' })).toEqual(['convertible']);
    expect(await matching(owner, { format: 'png' })).toEqual(['convertible', 'unchanged']);
    expect(await matching(owner, { format: 'avif' })).toEqual([]);
  });

  it.each<[string, Partial<Output>, RenditionFilter]>([
    ['motion', { motion: null }, { motion: 'static' }],
    ['range', { range: null }, { range: 'sdr' }],
    ['alpha', { alpha: null }, { transparency: 'opaque' }],
    ['alpha', { alpha: null }, { transparency: 'transparent' }],
  ])('excludes an unknown %s only from filters that need it', async (fact, facts, needing) => {
    const owner = `unknown-${fact}-${Object.values(needing).join()}`;
    await list(owner, owner, unknown(facts));
    expect(await matching(owner, needing)).toEqual([]);
    expect(await matching(owner, { format: 'webp', ...needing })).toEqual([]);
    expect(await matching(owner, { format: 'webp' })).toEqual([owner]);
    expect(await matching(owner)).toEqual([owner]);
    expect(await matching(owner, {})).toEqual([owner]);
    expect(await matching(owner, { coverage: {} })).toEqual([owner]);
  });

  it('finds binary and fractional alpha as transparent', async () => {
    const owner = 'transparency';
    for (const alpha of ['binary', 'fractional', 'opaque'] as const) {
      await list(`alpha-${alpha}`, owner, delivering({ alpha }));
    }
    expect(await matching(owner, { transparency: 'transparent' })).toEqual([
      'alpha-binary',
      'alpha-fractional',
    ]);
    expect(await matching(owner, { transparency: 'opaque' })).toEqual(['alpha-opaque']);
  });

  it('separates HDR from SDR outputs', async () => {
    const owner = 'range';
    await list('sdr-only', owner, delivering({ range: 'sdr' }));
    await list(
      'both-ranges',
      owner,
      delivering({ range: 'sdr' }, { format: 'avif', range: 'hdr', gamut: 'rec2020' })
    );
    expect(await matching(owner, { range: 'hdr' })).toEqual(['both-ranges']);
    expect(await matching(owner, { range: 'sdr' })).toEqual(['both-ranges', 'sdr-only']);
    expect(await matching(owner, { range: 'hdr', format: 'webp' })).toEqual([]);
  });

  async function matchingSizes(owner: string, filter: RenditionFilter, sizes: Size[]) {
    for (const [width, height] of sizes) {
      await list(`${owner}-${width}x${height}`, owner, madeFrom({ sizes: [[width, height]] }));
    }
    return (await matching(owner, filter)).map((id) => id.slice(owner.length + 1)).sort();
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
    async (name, [width, height], included, excluded) => {
      const sizes = [...excluded, ...included];
      expect(
        await matchingSizes(`shape-${name.replace(':', '-')}`, shape(width, height), sizes)
      ).toEqual(included.map((size) => size.join('x')).sort());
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
    expect(await matchingSizes('minimum', preset(1920, 1080), sizes)).toEqual([
      '1920x1080',
      '3840x2160',
    ]);
  });

  it('finds a small original by its shape alone', async () => {
    const owner = 'small-phone';
    await list(owner, owner, madeFrom({ sizes: [[540, 960]] }));
    expect(await matching(owner, shape(9, 16))).toEqual([owner]);
    expect(await matching(owner, preset(1080, 1920))).toEqual([]);
  });

  it('never takes the native size of one output for another', async () => {
    const owner = 'lent-size';
    const large = preset(1920, 1080);
    await list(
      owner,
      owner,
      madeFrom({ format: 'jpg', sizes: [[3840, 2160]] }, { format: 'avif', sizes: [[960, 540]] })
    );
    expect(await matching(owner, large)).toEqual([owner]);
    expect(await matching(owner, { format: 'jpg', ...large })).toEqual([owner]);
    expect(await matching(owner, { format: 'avif', ...large })).toEqual([]);
    expect(await matching(owner, { format: 'avif', ...shape(16, 9) })).toEqual([owner]);
  });

  it('never combines the native sizes of one output', async () => {
    const owner = 'combined-size';
    const sizes: Size[] = [
      [2000, 500],
      [1000, 2000],
    ];
    await list(owner, owner, madeFrom({ sizes }));
    expect(await matching(owner, { coverage: { minWidth: 1920 } })).toEqual([owner]);
    expect(await matching(owner, { coverage: { minHeight: 1080 } })).toEqual([owner]);
    expect(await matching(owner, { coverage: { minWidth: 1920, minHeight: 1080 } })).toEqual([]);
    expect(
      await matching(owner, {
        coverage: { minHeight: 1080, aspectRatio: { width: 4, height: 1 } },
      })
    ).toEqual([]);
  });

  it('follows the newest snapshot', async () => {
    const id = 'changing';
    await list(id, id, delivering({ format: 'avif' }));
    await store.recordAll([
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', delivering({ format: 'gif' })),
      buildAssetCapabilitiesAnnounced(`asset-${id}`, '1', delivering({ format: 'avif' })),
    ]);
    expect(await matching(id, { format: 'gif' })).toEqual([id]);
    expect(await matching(id, { format: 'avif' })).toEqual([]);
  });

  it('pages through the matches in color order, within one contributor', async () => {
    const owner = 'paged';
    const rendition: RenditionFilter = { format: 'avif', transparency: 'transparent' };
    const match = delivering({ format: 'avif', alpha: 'fractional' });
    const colored: Array<[string, string, AssetDeliveryCapabilities, string]> = [
      ['red-1', 'red', match, owner],
      ['red-2', 'red', match, owner],
      ['dark-1', 'dark-red', match, owner],
      ['dark-2', 'dark-red', match, owner],
      ['gray-1', 'neutral-gradient', match, owner],
      ['red-opaque', 'red', delivering({ format: 'avif', alpha: 'opaque' }), owner],
      ['red-elsewhere', 'red', match, 'someone-else'],
    ];
    for (const [id, color, delivery, profileId] of colored) {
      await list(id, profileId, delivery);
      await store.record(buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { name: color }));
    }
    const query = {
      profileId: owner,
      rendition,
      color: { targets: [{ color: '#FF0000' }] },
    } satisfies SearchWallpapers;
    const all = await page({ ...query, first: 10 });
    expect(all.ids).toEqual(['red-1', 'red-2', 'dark-1', 'dark-2', 'gray-1']);

    const pages: string[][] = [];
    let current = await page({ ...query, first: 2 });
    pages.push(current.ids);
    while (current.hasNextPage) {
      current = await page({ ...query, first: 2, after: current.endCursor ?? undefined });
      pages.push(current.ids);
    }
    expect(pages).toEqual([['red-1', 'red-2'], ['dark-1', 'dark-2'], ['gray-1']]);
    const back = await page({ ...query, last: 2, before: current.startCursor ?? undefined });
    expect(back.ids).toEqual(['dark-1', 'dark-2']);
  });

  it('adds the filter to an index from before it, and to each Wallpaper once it changes', async () => {
    const id = 'earlier';
    const { wallpaperIndex } = store.options;
    const earlierIndex = store.search.index('unfiltered_wallpapers');
    await list(id, id, qualifiedDelivery);

    const { body: mapping } = await store.client.indices.getMapping({ index: wallpaperIndex });
    const { mappings } = mapping[wallpaperIndex];
    const { outputs } = mappings.properties.asset.properties;
    expect(outputs.type).toBe('nested');
    delete mappings.properties.asset.properties.outputs;
    const settings = { 'index.mapping.total_fields.limit': 10100 };
    await store.client.indices.create({ index: earlierIndex, body: { settings, mappings } });
    const { body: stored } = await store.client.get({ index: wallpaperIndex, id });
    const { outputs: _added, ...asset } = stored._source.asset;
    await store.indexDocument(earlierIndex, id, { ...stored._source, asset });

    const upgraded = await acquireSearchFixture({ ...store.options, wallpaperIndex: earlierIndex });
    try {
      const { body: added } = await store.client.indices.getMapping({ index: earlierIndex });
      expect(added[earlierIndex].mappings.properties.asset.properties.outputs).toEqual(outputs);
      const found = async (rendition?: RenditionSelection) =>
        (
          await Effect.runPromise(
            upgraded.adapter.read.search({ size: 10, sortOrder: 'asc', rendition })
          )
        ).entries.map(({ wallpaper }) => wallpaper.wallpaperId);
      expect(await found()).toEqual([id]);
      expect(await found({ format: 'webp' })).toEqual([]);
      await Effect.runPromise(
        upgraded.project.record(
          buildAssetCapabilitiesAnnounced(`asset-${id}`, '2', qualifiedDelivery)
        )
      );
      expect(await found({ format: 'webp' })).toEqual([id]);
    } finally {
      await upgraded.dispose();
    }
  });
});
