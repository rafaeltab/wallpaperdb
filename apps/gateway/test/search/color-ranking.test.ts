import { Effect, Schema } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  COLOR_UTILITY_VERSION,
  type SearchSelection,
} from '../../src/capabilities/catalogue/index.js';
import { deliverableAssetDocument as assetFor } from '../dsl/domain/assets.js';
import { rankingCases as references } from '../dsl/domain/color-ranking.js';
import utilitiesReference from '../dsl/domain/color-reference.js';
import { startRankingFaultProxy } from '../dsl/protocols/color-ranking-proxy.js';
import { gatewayDsl } from '../dsl/index.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const referenceQuery = Schema.decodeUnknownSync(
  Schema.Struct({
    bool: Schema.Struct({
      must: Schema.Array(Schema.Unknown),
      should: Schema.Array(Schema.Unknown),
      minimum_should_match: Schema.Int,
    }),
  })
);
const timestamp = '2026-09-30T00:00:00.000Z';
const rendition = { format: 'png' as const, coverage: { minWidth: 1920, minHeight: 1080 } };
const filters = [
  { exists: { field: 'userId' } },
  { term: { 'asset.deliverable': true } },
  { term: { userId: 'ranking' } },
  {
    nested: {
      path: 'asset.outputs',
      query: {
        bool: {
          filter: [
            { term: { 'asset.outputs.format': 'png' } },
            { range: { 'asset.outputs.width': { gte: 1920 } } },
            { range: { 'asset.outputs.height': { gte: 1080 } } },
          ],
        },
      },
    },
  },
  { term: { colorReady: COLOR_UTILITY_VERSION } },
];

describe('Native wallpaper search port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  const selection = (color = references[0].ranking): SearchSelection => ({
    color,
    profileId: 'ranking',
    rendition,
    size: 100,
    sortOrder: 'desc',
  });

  beforeAll(async () => {
    await store.connect();
    const zeroBank = Object.fromEntries(
      Object.keys(utilitiesReference.cases[0].utilities).map((key) => [key, 0])
    );
    const index = async (
      id: string,
      utilities: Record<string, number>,
      extra: Record<string, unknown> = {}
    ) => {
      await store.client.index({
        index: store.options.wallpaperIndex,
        id,
        body: {
          wallpaperId: id,
          userId: 'ranking',
          asset: assetFor(id),
          uploadedAt: timestamp,
          updatedAt: timestamp,
          colorReady: COLOR_UTILITY_VERSION,
          utilities,
          ...extra,
        },
      });
    };
    for (const entry of utilitiesReference.cases) {
      await index(`fixture-${entry.name}`, entry.utilities);
    }
    await index('tie-z', utilitiesReference.cases[0].utilities);
    await index('tie-a', utilitiesReference.cases[0].utilities);
    await index('zero-score', zeroBank);
    await index('near-a', { ...zeroBank, r0004_v_q050_w1: 0.5 });
    await index('near-b', { ...zeroBank, r0004_v_q050_w1: Math.fround(0.5 + 2 ** -24) });
    const highBank = Object.fromEntries(Object.keys(zeroBank).map((key) => [key, 1]));
    await index('incomplete', highBank, { colorReady: undefined });
    await index('incompatible', highBank, { colorReady: 'other-version' });
    await index('outside-profile', highBank, { userId: 'outside' });
    await index('missing-contributor', highBank, { userId: undefined });
    await index('outside-rendition', highBank, {
      asset: assetFor('outside-rendition', 800, 720),
    });
    await store.client.indices.refresh({ index: store.options.wallpaperIndex });
  }, gatewayDsl.openSearch.setupTimeout);

  afterAll(() => store.disconnect());

  it.each(['relaxed', 'favorite', 'strict'] as const)(
    'matches every complete frozen %s ordered ranking and score',
    async (quality) => {
      for (const entry of references.filter((reference) => reference.quality === quality)) {
        const query = referenceQuery(entry.body.query);
        const reference = await store.client.search({
          index: store.options.wallpaperIndex,
          body: { ...entry.body, query: { bool: { ...query.bool, filter: filters } } },
        });
        expect(reference.body.timed_out).toBe(false);
        expect(reference.body._shards.failed).toBe(0);
        const expected = reference.body.hits.hits.map(
          (hit: { fields: { wallpaperId: string[] }; _score: number }) => ({
            id: hit.fields.wallpaperId[0],
            score: hit._score,
          })
        );
        const actual = await store.searchWallpapers(selection(entry.ranking));
        expect(
          actual.entries.map((hit) => ({ id: hit.wallpaper.wallpaperId, score: hit.cursor[0] })),
          entry.name
        ).toEqual(expected);
        expect(actual.total, entry.name).toBe(expected.length);
        expect(expected.some((hit: { id: string }) => hit.id === 'zero-score')).toBe(true);
        expect(
          expected.some(
            (hit: { id: string }) =>
              hit.id.startsWith('outside') ||
              ['incomplete', 'incompatible', 'missing-contributor'].includes(hit.id)
          )
        ).toBe(false);
      }
    }
  );

  it('pages an unchanged global ranking in either direction with stable score ties and near ties', async () => {
    const color = references.find(
      (reference) => reference.name === 'hex-#ff0000-vibe' && reference.quality === 'favorite'
    )?.ranking;
    if (!color) throw new Error('Missing favorite reference');
    const full = await store.searchWallpapers(selection(color));
    const all: typeof full.entries = [];
    let after: SearchSelection['searchAfter'];
    while (true) {
      const page = await store.searchWallpapers({
        ...selection(color),
        size: 3,
        searchAfter: after,
      });
      all.push(...page.entries);
      if (page.entries.length < 3) break;
      after = page.entries.at(-1)?.cursor;
    }
    expect(all).toEqual(full.entries);
    expect(all.findIndex((hit) => hit.wallpaper.wallpaperId === 'near-b')).toBeLessThan(
      all.findIndex((hit) => hit.wallpaper.wallpaperId === 'near-a')
    );
    expect(all.findIndex((hit) => hit.wallpaper.wallpaperId === 'tie-a')).toBeLessThan(
      all.findIndex((hit) => hit.wallpaper.wallpaperId === 'tie-z')
    );

    const backward: typeof full.entries = [];
    let before: SearchSelection['searchAfter'];
    while (true) {
      const page = await store.searchWallpapers({
        ...selection(color),
        size: 3,
        sortOrder: 'asc',
        searchAfter: before,
      });
      backward.push(...page.entries);
      if (page.entries.length < 3) break;
      before = page.entries.at(-1)?.cursor;
    }
    expect(backward.reverse()).toEqual(full.entries);
  });

  it('continues after a cursor document is removed from an otherwise unchanged ranking', async () => {
    const id = 'removed-cursor';
    const bank = Object.fromEntries(
      Object.keys(utilitiesReference.cases[0].utilities).map((key) => [key, 1])
    );
    await store.indexDocument(store.options.wallpaperIndex, id, {
      wallpaperId: id,
      userId: 'ranking',
      asset: assetFor(id),
      uploadedAt: timestamp,
      updatedAt: timestamp,
      colorReady: COLOR_UTILITY_VERSION,
      utilities: bank,
    });
    let removed = false;
    try {
      const full = await store.searchWallpapers(selection());
      const position = full.entries.findIndex((entry) => entry.wallpaper.wallpaperId === id);
      expect(position).toBeGreaterThanOrEqual(0);
      expect(full.entries.length - position).toBeGreaterThan(3);
      const cursor = full.entries[position]?.cursor;
      if (!cursor) throw new Error('Expected an indexed cursor document');
      await store.deleteDocument(store.options.wallpaperIndex, id);
      removed = true;
      const page = await store.searchWallpapers({ ...selection(), size: 3, searchAfter: cursor });
      expect(page.entries).toEqual(full.entries.slice(position + 1, position + 4));
    } finally {
      if (!removed) await store.deleteDocument(store.options.wallpaperIndex, id);
    }
  });

  it('rejects a ready bank missing a requested utility', async () => {
    const color = references.find((reference) => reference.ranking.utilities.length > 1)?.ranking;
    const missing = color?.utilities.at(-1)?.key;
    if (!color || !missing) throw new Error('Expected a multiple-target ranking fixture');
    const utilities = Object.fromEntries(
      Object.keys(utilitiesReference.cases[0].utilities)
        .filter((key) => key !== missing)
        .map((key) => [key, 0])
    );
    const id = 'missing-requested-utility';
    try {
      await store.indexDocument(store.options.wallpaperIndex, id, {
        wallpaperId: id,
        userId: 'ranking',
        asset: assetFor(id),
        uploadedAt: timestamp,
        updatedAt: timestamp,
        colorReady: COLOR_UTILITY_VERSION,
        utilities,
      });
      expect(
        await Effect.runPromise(Effect.flip(store.fixture.adapter.read.search(selection(color))))
      ).toMatchObject({ _tag: 'CatalogueUnavailable' });
    } finally {
      await store.deleteDocument(store.options.wallpaperIndex, id);
    }
  });

  describe('Malformed ranking responses', () => {
    let proxy: Awaited<ReturnType<typeof startRankingFaultProxy>>;

    beforeAll(async () => {
      proxy = await startRankingFaultProxy(store.options);
    });
    afterAll(async () => {
      await proxy?.close();
    });

    it.each([
      'timeout',
      'shards',
      'missing-id',
      'duplicate-id',
      'score',
      'score-and-sort',
      'utility-above-one',
      'missing-ready',
      'incompatible-ready',
      'wrong-profile',
      'wrong-rendition',
      'sort',
      'order',
      'order-asc',
      'stale',
      'stale-asc',
      'cursor-interior-final',
      'cursor-interior-final-asc',
      'cursor-terminal-final',
      'cursor-terminal-final-asc',
      'cursor-interior-full',
      'cursor-interior-full-asc',
      'cursor-terminal-full',
      'cursor-terminal-full-asc',
      'cursor-empty',
      'cursor-empty-asc',
      'cursor-skip-full',
      'cursor-skip-full-asc',
      'first-skip-full',
      'first-skip-full-asc',
      'total',
      'truncated',
    ] as const)('rejects an incomplete or malformed %s ranking', async (selectedFault) => {
      const orderedSelection: SearchSelection = {
        ...selection(),
        sortOrder: selectedFault.endsWith('-asc') ? 'asc' : 'desc',
      };
      const full = await store.searchWallpapers(orderedSelection);
      try {
        expect(
          (await Effect.runPromise(proxy.adapter.read.search(orderedSelection))).entries.length
        ).toBe(12);
        proxy.injectFault(selectedFault);
        const cursor = full.entries[selectedFault.startsWith('cursor') ? 6 : 3]?.cursor;
        if (!cursor) throw new Error('Expected a complete ranking fixture');
        const requested =
          selectedFault.startsWith('stale') || selectedFault.startsWith('cursor')
            ? {
                ...orderedSelection,
                size: selectedFault.includes('final') ? 6 : 3,
                searchAfter: cursor,
              }
            : selectedFault.startsWith('first-skip-full')
              ? { ...orderedSelection, size: 3 }
              : orderedSelection;
        expect(
          await Effect.runPromise(Effect.flip(proxy.adapter.read.search(requested)))
        ).toMatchObject({ _tag: 'CatalogueUnavailable' });
      } finally {
        proxy.reset();
      }
    });

    it('serves a full non-color first page without requiring a reverse query', async () => {
      const uncolored: SearchSelection = {
        profileId: 'ranking',
        rendition,
        size: 3,
        sortOrder: 'asc',
      };
      const expected = await store.searchWallpapers(uncolored);
      try {
        proxy.injectFault('non-color-first-reverse-timeout');
        const actual = await Effect.runPromise(proxy.adapter.read.search(uncolored));
        expect(actual).toEqual(expected);
      } finally {
        proxy.reset();
      }
    });

    it.each([
      ['interior', 'desc'],
      ['terminal', 'desc'],
      ['empty', 'desc'],
      ['interior', 'asc'],
      ['terminal', 'asc'],
      ['empty', 'asc'],
    ] as const)(
      'rejects an incomplete non-color %s cursor page in %s order',
      async (omission, sortOrder) => {
        const uncolored: SearchSelection = {
          profileId: 'ranking',
          rendition,
          size: 100,
          sortOrder,
        };
        const full = await store.searchWallpapers(uncolored);
        const cursor = full.entries.at(-5)?.cursor;
        if (!cursor) throw new Error('Expected a complete non-color fixture');
        const requested = { ...uncolored, size: 6, searchAfter: cursor };
        expect(
          (await Effect.runPromise(proxy.adapter.read.search(requested))).entries
        ).toHaveLength(4);
        try {
          proxy.injectFault(`non-color-cursor-${omission}`);
          expect(
            await Effect.runPromise(Effect.flip(proxy.adapter.read.search(requested)))
          ).toMatchObject({ _tag: 'CatalogueUnavailable' });
        } finally {
          proxy.reset();
        }
      }
    );

    it.each(['wrong-profile', 'wrong-rendition'] as const)(
      'rejects a non-color hit with %s despite a matching ID and cursor',
      async (selectedFault) => {
        const uncolored: SearchSelection = {
          profileId: 'ranking',
          rendition,
          size: 100,
          sortOrder: 'asc',
        };
        try {
          proxy.injectFault(selectedFault);
          expect(
            await Effect.runPromise(Effect.flip(proxy.adapter.read.search(uncolored)))
          ).toMatchObject({ _tag: 'CatalogueUnavailable' });
        } finally {
          proxy.reset();
        }
      }
    );
  });
});
