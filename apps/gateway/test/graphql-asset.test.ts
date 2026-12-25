import { afterEach, describe, expect, it } from 'vitest';
import type { Wallpaper } from '../src/capabilities/catalogue/index.js';
import { wallpaper as listed, setup as setupCatalogue } from './helpers/catalogue.js';
import { applications, closeApplications, setup, wallpaper } from './helpers/graphql.js';
import { createTestHttpApp, httpConfig } from './helpers/http-fixture.js';
import { drivingAdapterUnitTests } from './helpers/tags.js';

afterEach(closeApplications);

describe('Wallpaper Asset GraphQL contract', drivingAdapterUnitTests, () => {
  it('returns every delivery fact of an Asset, with unknown facts explicit', async () => {
    const { query, inbound } = await setup();
    const limits = {
      maxWidth: 4096,
      maxHeight: 2160,
      maxPixels: 8847360,
      maxAnimationFrames: 1,
      maxAnimationPixels: 8847360,
      maxOutputBytes: 5368709120,
      fits: ['inside', 'cover'],
    } as const;
    inbound.wallpaperOutcome = {
      ...wallpaper,
      variants: [],
      asset: {
        id: 'asset/a',
        capabilities: [
          {
            kind: 'qualified',
            format: 'avif',
            motion: 'static',
            range: 'hdr',
            gamut: 'rec2020',
            depth: { kind: 'gain-map', baseBits: 8, mapBits: 10 },
            alpha: 'fractional',
            coverage: [{ width: 1600, height: 900, limits }],
          },
          {
            kind: 'original-only',
            format: 'png',
            motion: null,
            range: null,
            gamut: null,
            depth: null,
            alpha: null,
            coverage: [{ width: 1600, height: 900, limits: null }],
          },
        ],
      },
    };
    const response = await query(
      `{getWallpaper(wallpaperId:"wlpr_a"){variants{url} asset{id url capabilities{kind format motion range gamut depth{kind bits baseBits mapBits} alpha coverage{width height limits{maxWidth maxHeight maxPixels maxAnimationFrames maxAnimationPixels maxOutputBytes fits}}}}}}`
    );
    expect(response.body).toEqual({
      data: {
        getWallpaper: {
          variants: [],
          asset: {
            id: 'asset/a',
            url: 'http://asset:3000/assets/asset%2Fa',
            capabilities: [
              {
                kind: 'QUALIFIED',
                format: 'AVIF',
                motion: 'STATIC',
                range: 'HDR',
                gamut: 'REC2020',
                depth: { kind: 'GAIN_MAP', bits: null, baseBits: 8, mapBits: 10 },
                alpha: 'FRACTIONAL',
                coverage: [
                  { width: 1600, height: 900, limits: { ...limits, fits: ['INSIDE', 'COVER'] } },
                ],
              },
              {
                kind: 'ORIGINAL_ONLY',
                format: 'PNG',
                motion: null,
                range: null,
                gamut: null,
                depth: null,
                alpha: null,
                coverage: [{ width: 1600, height: 900, limits: null }],
              },
            ],
          },
        },
      },
    });
  });
  it.each(['wlp_a', 'wlpr_a'])('looks a Wallpaper up by its ID %s', async (id) => {
    const { query, inbound } = await setup();
    const response = await query(`{getWallpaper(wallpaperId:"${id}"){wallpaperId}}`);
    expect(response.body.errors).toBeUndefined();
    expect(inbound.calls).toEqual([{ operation: 'wallpaper', input: id }]);
  });
  /** As many rows and native sizes as Asset announces for the Sources of one Asset. */
  const largestAsset: Wallpaper['asset'] = {
    id: 'asset_01h455vb4pex5vsknk084sn02q',
    capabilities: Array.from({ length: 86 }, (_, row) => ({
      kind: 'qualified',
      format: 'webp',
      motion: 'animated',
      range: 'hdr',
      gamut: 'rec2020',
      depth: { kind: 'gain-map', baseBits: 10, mapBits: 10 },
      alpha: 'fractional',
      coverage: Array.from({ length: row < 16 ? 6 : 5 }, () => ({
        width: 16384,
        height: 16384,
        limits: {
          maxWidth: 16384,
          maxHeight: 16384,
          maxPixels: 268435456,
          maxAnimationFrames: 1000,
          maxAnimationPixels: 268435456,
          maxOutputBytes: 5368709120,
          fits: ['inside', 'cover'],
        },
      })),
    })),
  };
  it('answers the details page about an Asset with every capability at the default limits', async () => {
    const { query, inbound } = await setup();
    inbound.wallpaperOutcome = { ...wallpaper, variants: [], asset: largestAsset };
    const response = await query(`{getWallpaper(wallpaperId:"wlp_a"){
      wallpaperId profileId uploadedAt updatedAt
      profile{id version handle displayName picture{id} canonicalPath}
      asset{id url capabilities{
        kind format motion range gamut depth{kind bits baseBits mapBits} alpha
        coverage{width height limits{maxWidth maxHeight maxPixels fits}}
      }}
    }}`);
    expect(response.body.errors).toBeUndefined();
    expect(response.body.data.getWallpaper.asset.capabilities).toHaveLength(86);
  });
  // Limits are one level deeper than the default depth of 7 reaches in a list.
  const limits = `limits {
    maxWidth maxHeight maxPixels maxAnimationFrames maxAnimationPixels maxOutputBytes fits
  }`;
  it.each([
    { depth: 7, coverage: 'width height', most: 23 },
    { depth: 10, coverage: `width height ${limits}`, most: 7 },
  ])(
    'lists every capability of at most $most Wallpapers at depth $depth',
    async ({ depth, coverage, most }) => {
      const { read, catalogue } = await setupCatalogue();
      read.response = {
        entries: Array.from({ length: most }, (_, index) => ({
          wallpaper: { ...listed(`wlp_${index}`), asset: largestAsset },
          cursor: [index],
        })),
        total: most,
      };
      const app = await createTestHttpApp({ ...httpConfig, graphqlMaxDepth: depth }, { catalogue });
      applications.push(app);
      const sizes: number[] = [];
      for (const first of [most, most + 1, 100]) {
        const response = await app.inject({
          method: 'POST',
          url: '/graphql',
          payload: {
            query: `query($first:Int) {searchWallpapers(first:$first) {edges {node {
              asset {id url capabilities {
                kind format motion range gamut depth {kind bits baseBits mapBits} alpha
                coverage {${coverage}}
              }}
            }}}}`,
            variables: { first },
          },
        });
        sizes.push(response.body.length);
        expect(response.json().errors?.[0].extensions.code).toBe(
          first === most ? undefined : 'COMPLEXITY_LIMIT_EXCEEDED'
        );
      }
      expect(read.selections).toHaveLength(1);
      // Even when every listed Asset is the largest possible.
      expect(sizes[0]).toBeGreaterThan(100_000);
      expect(sizes[0]).toBeLessThan(2_000_000);
    }
  );
});
