import { describe, expect, it } from 'vitest';
import {
  buildWallpaperFilter,
  buildWallpaperSort,
  getColorBadgeLabel,
  hasBrowseFilters,
  parseBrowseSearch,
  renditionBadgeLabels,
  SIZE_AND_SHAPE_OPTIONS,
  sizeAndShapeLabel,
} from '@/features/browse';
import { capabilityTests } from '../helpers/tags';

describe('browse filters', capabilityTests, () => {
  it('preserves an exact Profile ID in the URL and combines it with the other filters', () => {
    const state = parseBrowseSearch({ profileId: 'user_Ada', profile: 'Ada Lovelace' });

    expect(state).toMatchObject({ profileId: 'user_Ada' });
    expect(buildWallpaperFilter({ profileId: state.profileId })).toEqual({
      profileId: 'user_Ada',
    });
    expect(
      buildWallpaperFilter({ format: 'png', sizeAndShape: '16-9', profileId: state.profileId })
    ).toEqual({
      profileId: 'user_Ada',
      rendition: { format: 'PNG', coverage: { aspectRatio: { width: 16, height: 9 } } },
    });
    expect(parseBrowseSearch({ profileId: '' }).profileId).toBeUndefined();
    expect(parseBrowseSearch({ profileId: ['user_Ada'] }).profileId).toBeUndefined();
  });

  it('keeps only supported format values from route search', () => {
    expect(
      parseBrowseSearch({
        after: 'cursor_123',
        color: '#ff0000',
        format: 'png',
        sizeAndShape: '16-9',
      })
    ).toEqual({
      after: 'cursor_123',
      color: '#FF0000',
      format: 'png',
      sizeAndShape: '16-9',
    });

    expect(
      parseBrowseSearch({ after: 'cursor_123', color: 'red', format: 'tiff', sizeAndShape: '3-1' })
    ).toEqual({
      after: 'cursor_123',
      color: undefined,
      format: undefined,
      sizeAndShape: undefined,
    });
  });

  it.each([
    [{ format: 'jpeg' }, { format: 'JPG' }],
    [{ format: 'png' }, { format: 'PNG' }],
    [{ format: 'webp' }, { format: 'WEBP' }],
    [{ format: 'avif' }, { format: 'AVIF' }],
    [{ format: 'gif' }, { format: 'GIF' }],
    [{ range: 'sdr' }, { range: 'SDR' }],
    [{ range: 'hdr' }, { range: 'HDR' }],
    [{ motion: 'static' }, { motion: 'STATIC' }],
    [{ motion: 'animated' }, { motion: 'ANIMATED' }],
    [{ transparency: 'opaque' }, { transparency: 'OPAQUE' }],
    [{ transparency: 'transparent' }, { transparency: 'TRANSPARENT' }],
    [
      { format: 'avif', range: 'hdr', motion: 'animated', transparency: 'transparent' },
      { format: 'AVIF', range: 'HDR', motion: 'ANIMATED', transparency: 'TRANSPARENT' },
    ],
  ])('asks for one output with the characteristics that the URL names: %j', (search, rendition) => {
    expect(buildWallpaperFilter(parseBrowseSearch(search))).toEqual({ rendition });
  });

  it('ignores unknown characteristics in the URL', () => {
    const state = parseBrowseSearch({
      format: 'image/png',
      range: 'HDR',
      motion: ['static'],
      transparency: 'binary',
    });
    expect(buildWallpaperFilter(state)).toBeUndefined();
    expect(hasBrowseFilters(state)).toBe(false);
  });

  it.each([
    { profileId: 'ada' },
    { color: '#FF0000' },
    { colors: [{ color: '#FF0000' }] },
    { range: 'hdr' },
    { sizeAndShape: '16-9' },
  ])('counts %j as a filter, unlike the position in the results', (search) => {
    expect(hasBrowseFilters(parseBrowseSearch(search))).toBe(true);
    expect(hasBrowseFilters(parseBrowseSearch({ after: 'cursor' }))).toBe(false);
  });

  it('offers each device its presets and ratios', () => {
    expect(
      SIZE_AND_SHAPE_OPTIONS.map(({ device, presets, ratios }) => [
        device,
        presets.map(({ label }) => label),
        ratios.map(({ label }) => label),
      ])
    ).toEqual([
      [
        'Desktop',
        ['1920 × 1080', '2560 × 1440', '3840 × 2160'],
        ['16:9', '16:10', '4:3', '1:1'],
      ],
      [
        'Ultrawide',
        ['2560 × 1080', '3440 × 1440', '5120 × 1440'],
        ['21:9', '43:18', '64:27', '32:9'],
      ],
      ['Phone', ['1080 × 1920', '1080 × 2400', '1440 × 3200'], ['9:16', '9:20']],
    ]);
  });

  it('asks for the minimum size and shape of a preset, and only the shape of a ratio', () => {
    const coverage = (sizeAndShape: string) =>
      buildWallpaperFilter(parseBrowseSearch({ sizeAndShape }));
    expect(coverage('3440x1440')).toEqual({
      rendition: {
        coverage: {
          minWidth: 3440,
          minHeight: 1440,
          aspectRatio: { width: 3440, height: 1440 },
        },
      },
    });
    expect(coverage('9-20')).toEqual({
      rendition: { coverage: { aspectRatio: { width: 9, height: 20 } } },
    });
  });

  it('maps the selected hex color to one favorite vibe target without a requested proportion', () => {
    expect(buildWallpaperSort(undefined)).toBeUndefined();
    expect(buildWallpaperSort('invalid')).toBeUndefined();
    expect(buildWallpaperSort('#ff0000')).toEqual({
      color: {
        mode: 'VIBE',
        quality: 'FAVORITE',
        targets: [{ color: '#FF0000' }],
      },
    });
  });

  it('formats active filter badges using user-facing labels', () => {
    expect(getColorBadgeLabel('#ff0000')).toBe('Color: #FF0000');
    expect(renditionBadgeLabels({})).toEqual([]);
    expect(
      renditionBadgeLabels({
        format: 'webp',
        range: 'hdr',
        motion: 'static',
        transparency: 'opaque',
      })
    ).toEqual(['Format: WebP', 'Dynamic range: HDR', 'Motion: Static', 'Transparency: Opaque']);
    expect(sizeAndShapeLabel('1080x2400')).toBe('1080 × 2400 or larger');
    expect(sizeAndShapeLabel('16-10')).toBe('16:10, any size');
    expect(sizeAndShapeLabel(undefined)).toBeUndefined();
  });
});

describe('advanced browse color preferences', capabilityTests, () => {
  it('restores a mixed color search from the URL and sends complete per-target utilities', () => {
    const state = parseBrowseSearch({
      colors: [
        { color: '#004aff', quality: 'RELAXED' },
        { name: 'DARK', percent: 0, quality: 'STRICT' },
        { name: 'MONOCHROMATIC', percent: 40 },
      ],
      profileId: 'artist',
      format: 'png',
      after: 'cursor',
    });
    expect(state.colors).toEqual([
      { color: '#004AFF', quality: 'RELAXED' },
      { name: 'DARK', percent: 0, quality: 'STRICT' },
      { name: 'MONOCHROMATIC', percent: 40, quality: 'FAVORITE' },
    ]);
    expect(buildWallpaperSort(state.colors)).toEqual({
      color: {
        targets: [
          { color: '#004AFF', mode: 'VIBE', quality: 'RELAXED' },
          { name: 'DARK', mode: 'PROPORTIONS', percent: 0, quality: 'STRICT' },
          { name: 'MONOCHROMATIC', mode: 'PROPORTIONS', percent: 40, quality: 'FAVORITE' },
        ],
      },
    });
  });
  it.each(
    [
      [{ color: '#bad' }],
      [{ name: 'UNKNOWN' }],
      [{ color: '#004AFF', name: 'BLUE' }],
      [{ name: 'DARK', percent: 15 }],
      [{ name: 'DARK', quality: 'BAD' }],
      [
        { name: 'DARK', percent: 70 },
        { name: 'LIGHT', percent: 70 },
      ],
      Array.from({ length: 11 }, () => ({ name: 'DARK' })),
    ].map((colors) => ({ colors }))
  )('does not admit malformed or over-budget URL preferences %j', ({ colors }) => {
    expect(parseBrowseSearch({ colors }).colors).toBeUndefined();
  });
  it('rejects duplicate URL colors after normalizing hex case', () => {
    const state = parseBrowseSearch({
      colors: [{ color: '#004aff' }, { color: '#004AFF' }],
    });

    expect(state.colors).toBeUndefined();
  });
});
