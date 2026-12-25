import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { COLOR_UTILITY_VERSION, type SearchSelection } from '../../capabilities/catalogue/index.js';
import { toWallpaper, wallpaperSearchResponse } from './documents.js';

const index = 'wallpapers';
const id = 'wallpaper-1';
const selection: SearchSelection = {
  color: {
    targetCount: 3,
    utilities: [
      { key: 'first', multiplicity: 2 },
      { key: 'second', multiplicity: 1 },
    ],
  },
  size: 1,
  sortOrder: 'desc',
};

function response(score: number, first = 0.25, second = 0.75) {
  return {
    timed_out: false,
    _shards: { total: 1, successful: 1, failed: 0 },
    hits: {
      total: { value: 1, relation: 'eq' },
      hits: [
        {
          _id: id,
          _index: index,
          _source: {
            wallpaperId: id,
            userId: 'profile-1',
            asset: {
              assetId: 'asset-1',
              deliverable: true as const,
              revision: '1',
              snapshot: {
                assetId: 'asset-1',
                revision: '1',
                terminal: false,
                nativeCoverage: [{ width: 1920, height: 1080 }],
                limits: [],
                capabilities: [
                  {
                    kind: 'original-only' as const,
                    format: 'png' as const,
                    motion: 'static' as const,
                    range: null,
                    gamut: null,
                    depth: null,
                    alpha: 'opaque' as const,
                    coverage: [{ nativeIndex: 0, limitsIndex: null }],
                  },
                ],
              },
            },
            uploadedAt: '2026-09-30T00:00:00Z',
            updatedAt: '2026-09-30T00:00:00Z',
            colorReady: COLOR_UTILITY_VERSION,
          },
          _score: score,
          fields: {
            wallpaperId: [id],
            'utilities.first': [first],
            'utilities.second': [second],
          },
          sort: [score, id],
        },
      ],
    },
  };
}

// TESTING_GLOSSARY.md classification; package scripts select tests by tag.
const contractDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/contract', 'technique/example-based'],
};

describe('OpenSearch color ranking response', contractDetailTests, () => {
  it('accepts a native float score that weights repeated targets', async () => {
    const score = Math.fround((2 * 0.25 + 0.75) / 3);
    const result = await Effect.runPromise(
      wallpaperSearchResponse(selection, index)(response(score))
    );
    expect(result.hits.hits[0]?._score).toBe(score);
  });

  it('accepts exact zero and one utility values', async () => {
    const score = Math.fround(1 / 3);
    const result = await Effect.runPromise(
      wallpaperSearchResponse(selection, index)(response(score, 0, 1))
    );
    expect(result.hits.hits[0]?._score).toBe(score);
  });

  it.each([
    ['missing', undefined],
    ['incompatible', 'older-utility-version'],
  ] as const)('rejects a color hit with %s utility readiness', async (_case, version) => {
    const score = Math.fround((2 * 0.25 + 0.75) / 3);
    const changed = response(score);
    if (version === undefined) Reflect.deleteProperty(changed.hits.hits[0]._source, 'colorReady');
    else changed.hits.hits[0]._source.colorReady = version;
    await expect(
      Effect.runPromise(wallpaperSearchResponse(selection, index)(changed))
    ).rejects.toThrow();
  });

  it('does not expose the utility version in a returned wallpaper', () => {
    const score = Math.fround((2 * 0.25 + 0.75) / 3);
    expect(toWallpaper(response(score).hits.hits[0]._source)).not.toHaveProperty('colorReady');
  });

  it('rejects a changed score even when the sort cursor changes with it', async () => {
    const changed = response(0.5);
    await expect(
      Effect.runPromise(wallpaperSearchResponse(selection, index)(changed))
    ).rejects.toThrow();
  });

  it('rejects a nonzero score for zero-valued selected utilities', async () => {
    const changed = response(0.01, 0, 0);
    await expect(
      Effect.runPromise(wallpaperSearchResponse(selection, index)(changed))
    ).rejects.toThrow();
  });

  it.each([
    { first: 1.25, second: 0 },
    { first: -0.25, second: 0.75 },
  ])(
    'rejects an out-of-range utility even with a matching score and sort',
    async ({ first, second }) => {
      const score = Math.fround((2 * first + second) / 3);
      await expect(
        Effect.runPromise(wallpaperSearchResponse(selection, index)(response(score, first, second)))
      ).rejects.toThrow();
    }
  );
});
