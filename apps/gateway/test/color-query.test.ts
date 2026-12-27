import { describe, expect, it } from 'vitest';
import { COLOR_FEATURE_NAMES, type ColorQuery } from '../src/capabilities/catalogue/index.js';
import { gatewayDsl } from './dsl/index.js';
import { rankingCases } from './dsl/domain/color-ranking.js';
import { capabilityTests } from './tags.js';

describe('Catalogue color query admission', capabilityTests, () => {
  it('resolves every supported frozen input to its original-count utility ranking', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    for (const entry of rankingCases) {
      const outcome = await catalogue.browseWallpapers({
        color: { ...entry.query, quality: entry.quality, targets: [...entry.query.targets] },
      });
      catalogue.expectFoundWallpapers(outcome);
      expect(
        catalogue.driver.wallpaperSelections.at(-1)?.color,
        `${entry.name}/${entry.quality}`
      ).toEqual(entry.ranking);
    }
  });

  it('defaults to the favorite vibe and resolves the nearest stored anchor', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ color: { targets: [{ color: '#ff0000' }] } })
    );

    expect(catalogue.driver.wallpaperSelections[0]).toMatchObject({
      color: { utilities: [{ key: 'r0004_v_q050_w1', multiplicity: 1 }], targetCount: 1 },
      sortOrder: 'desc',
    });
  });

  it('resolves a color one step from black to the black anchor', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ color: { targets: [{ color: '#010101' }] } })
    );

    expect(catalogue.driver.wallpaperSelections[0]?.color).toEqual({
      utilities: [{ key: 'r0000_v_q050_w1', multiplicity: 1 }],
      targetCount: 1,
    });
  });

  it.each(['relaxed', 'favorite', 'strict'] as const)(
    'preserves independent proportions with %s quality',
    async (quality) => {
      for (const targets of [
        [{ color: '#ff0000', percent: 0 }],
        [{ color: '#ff0000', percent: 40 }],
        [
          { color: '#ff0000', percent: 80 },
          { name: 'grayscale', percent: 80 },
        ],
      ]) {
        const catalogue = await gatewayDsl.catalogue.inProcess();
        catalogue.expectFoundWallpapers(
          await catalogue.browseWallpapers({ color: { mode: 'proportions', quality, targets } })
        );
        expect(catalogue.driver.wallpaperSelections[0]?.color?.targetCount).toBe(targets.length);
        expect(catalogue.driver.wallpaperSelections[0]?.color?.utilities[0]?.key).toContain(
          `_p${String(targets[0].percent).padStart(3, '0')}_`
        );
      }
    }
  );

  it.each(COLOR_FEATURE_NAMES)('admits the named target %s', async (name) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ color: { targets: [{ name }] } })
    );

    expect(catalogue.driver.wallpaperSelections[0]?.color?.targetCount).toBe(1);
  });

  it('preserves duplicate contributions by complete key and original target count', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    await catalogue.browseWallpapers({
      color: {
        mode: 'proportions',
        targets: [
          { color: '#ff0000', percent: 20 },
          { color: '#fe0000', percent: 20 },
          { color: '#ff0000', percent: 60 },
        ],
      },
    });

    expect(catalogue.driver.wallpaperSelections[0]?.color).toEqual({
      targetCount: 3,
      utilities: [
        { key: 'r0004_p020_q050_w1', multiplicity: 2 },
        { key: 'r0004_p060_q050_w1', multiplicity: 1 },
      ],
    });
  });

  it('admits ten targets and rejects caller-controlled work above that bound', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const targets = Array.from({ length: 11 }, () => ({ name: 'dark' }));

    catalogue.expectInvalidSearch(await catalogue.browseWallpapers({ color: { targets } }));
    expect(catalogue.driver.wallpaperSelections).toEqual([]);

    catalogue.expectFoundWallpapers(
      await catalogue.browseWallpapers({ color: { targets: targets.slice(0, 10) } })
    );
  });

  it.each([
    { targets: [] },
    { targets: [{}] },
    { targets: [{ color: '#ff0000', name: 'red' }] },
    { targets: [{ color: '#f00' }] },
    { targets: [{ color: '#zz0000' }] },
    { targets: [{ color: '#ff00000' }] },
    { targets: [{ color: 'x#ff0000' }] },
    { targets: [{ name: 'unknown' }] },
    { targets: [{ color: '#ff0000', percent: 20 }] },
    ...[undefined, -10, 110, 15, Number.NaN, Infinity].map((percent) => ({
      mode: 'proportions' as const,
      targets: [{ color: '#ff0000', percent }],
    })),
  ] satisfies ColorQuery[])('rejects unsupported intent before reading %j', async (color) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidSearch(await catalogue.browseWallpapers({ color }));
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });
});

describe('Catalogue per-target color preferences', capabilityTests, () => {
  it('rejects invalid target identity before checking the requested percentage', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidSearch(
      await catalogue.browseWallpapers({
        color: { targets: [{ color: '#f00', mode: 'proportions', percent: 15 }] },
      }),
      'Color must be a six-digit sRGB hex'
    );
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });

  it('mixes vibe and proportion utilities and preserves per-target quality and duplicate weight', async () => {
    const catalogue = await gatewayDsl.catalogue.inProcess();
    const color: ColorQuery = {
      mode: 'proportions',
      quality: 'strict',
      targets: [
        { color: '#ff0000', mode: 'vibe', quality: 'relaxed' },
        { color: '#fe0000', mode: 'vibe', quality: 'relaxed' },
        { name: 'dark', percent: 0, quality: 'favorite' },
        { name: 'monochromatic', mode: 'proportions', percent: 40 },
      ],
    };

    catalogue.expectFoundWallpapers(await catalogue.browseWallpapers({ color }));

    expect(catalogue.driver.wallpaperSelections[0]?.color).toEqual({
      targetCount: 4,
      utilities: [
        { key: 'r0004_v_q000_w0', multiplicity: 2 },
        { key: 'n_dark_p000_q050_w1', multiplicity: 1 },
        { key: 'n_monochromatic_p040_q100_w3', multiplicity: 1 },
      ],
    });
  });

  it.each([
    { color: '#ff0000', mode: 'vibe' as const, percent: 10 },
    { name: 'dark', mode: 'proportions' as const },
    { name: 'rainbow', mode: 'proportions' as const, percent: 15 },
  ])('rejects incompatible per-target mode and percent before reading %j', async (target) => {
    const catalogue = await gatewayDsl.catalogue.inProcess();

    catalogue.expectInvalidSearch(
      await catalogue.browseWallpapers({ color: { targets: [target] } })
    );
    expect(catalogue.driver.wallpaperSelections).toEqual([]);
  });
});
