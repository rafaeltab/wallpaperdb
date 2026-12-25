import { describe, expect, it } from 'vitest';
import { deviceSizes } from '@/features/device-sizes';
import {
  downloadOptions,
  type EncodingRequest,
  type Original,
} from '@/features/wallpaper-download';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { bits, originalOnly, qualified } from '../fixtures/asset-capabilities';
import { capabilityTests } from '../helpers/tags';

const url = 'https://asset.example/assets/a';
const photo = { width: 3000, height: 2000 };
const fullHd = { width: 1920, height: 1080 };
const sdrOriginal: Original = {
  ...photo,
  format: 'jpg',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};
const hdrOriginal: Original = {
  ...sdrOriginal,
  format: 'avif',
  range: 'hdr',
  gamut: 'p3',
  depth: { kind: 'single', bits: 10 },
};
const hdr = { range: 'HDR', gamut: 'P3', depth: bits(10) } as const;
const hdrCapabilities = [
  qualified('WEBP', [photo]),
  qualified('AVIF', [photo], { depth: bits(12) }),
  qualified('AVIF', [photo], hdr),
];

const options = (
  capabilities: DetailedAssetCapability[],
  original = sdrOriginal,
  request: EncodingRequest = {}
) => downloadOptions({ url, capabilities }, original, request);
const selectors = (outcome: ReturnType<ReturnType<typeof options>['outcome']>) =>
  outcome.kind === 'available' ? Object.fromEntries(new URL(outcome.url).searchParams) : undefined;
const choices = (listed: ReturnType<typeof options>['colors']) =>
  listed.map(({ label, available }) => (available ? label : `(${label})`));

describe('Download sizes', capabilityTests, () => {
  it.each([
    ['a 3:2 picture', photo, fullHd, { width: 1620, height: 1080 }],
    ['a tall box', photo, { width: 1080, height: 1920 }, { width: 1080, height: 720 }],
    [
      'halves, which round up',
      { width: 4, height: 3 },
      { width: 2, height: 9 },
      { width: 2, height: 2 },
    ],
    ['the picture itself', photo, photo, photo],
    ['a box one pixel away', { width: 3840, height: 2158 }, fullHd, fullHd],
    [
      'no one-pixel enlargement',
      { width: 1920, height: 1079 },
      fullHd,
      { width: 1920, height: 1079 },
    ],
  ])('shows the size Asset delivers for %s', (_name, native, box, expected) => {
    expect(options([qualified('JPG', [native])]).outcome(box)).toMatchObject({
      kind: 'available',
      ...expected,
    });
  });

  it('asks for exactly the announced output, inside the chosen size', () => {
    const outcome = options([qualified('JPG', [photo])]).outcome(fullHd);
    expect(selectors(outcome)).toEqual({
      w: '1920',
      h: '1080',
      fit: 'inside',
      format: 'jpg',
      range: 'sdr',
      gamut: 'srgb',
      motion: 'static',
      depth: '8',
      transparency: 'coerce',
    });
  });

  it('says when the chosen shape differs from the original', () => {
    const { outcome } = options([qualified('JPG', [{ width: 3840, height: 2160 }])]);
    expect(outcome(fullHd)).toMatchObject({ reshaped: false });
    expect(outcome({ width: 1080, height: 1920 })).toMatchObject({ reshaped: true });
  });

  it('refuses sizes that would enlarge the picture', () => {
    const { outcome, largest } = options([qualified('JPG', [photo])]);
    const enlarged = deviceSizes
      .flatMap(({ sizes }) => sizes)
      .filter((size) => outcome(size).kind === 'enlarges');
    // 5120 × 1440 becomes 2160 × 1440, which a 3000 × 2000 picture can fill.
    expect(enlarged).toEqual([{ width: 3840, height: 2160 }]);
    expect(largest).toMatchObject(photo);
  });

  it('uses another Source of the same output for sizes the smallest one is too small for', () => {
    const small = { width: 1500, height: 1000 };
    const { outcome } = options([qualified('JPG', [photo, small])]);
    expect(outcome(fullHd)).toMatchObject({ kind: 'available', width: 1620, height: 1080 });
  });

  it.each([
    ['width', { maxWidth: 1600 }, { maxWidth: 1600, maxHeight: 8192, maxPixels: 33554432 }],
    ['height', { maxHeight: 1000 }, { maxWidth: 8192, maxHeight: 1000, maxPixels: 33554432 }],
    [
      'pixel',
      { maxPixels: 1620 * 1080 - 1 },
      { maxWidth: 8192, maxHeight: 8192, maxPixels: 1620 * 1080 - 1 },
    ],
  ])(
    'refuses sizes beyond the announced %s limit and reports the limits',
    (_name, limits, expected) => {
      const { outcome } = options([qualified('JPG', [photo], {}, limits)]);
      expect(outcome(fullHd)).toEqual({ kind: 'unsupported', reason: 'limits', limits: expected });
    }
  );

  it('refuses fits not in the announced limits', () => {
    const { outcome } = options([qualified('JPG', [photo], {}, { fits: ['COVER'] })]);
    expect(outcome(fullHd)).toEqual({ kind: 'unsupported', reason: 'fit' });
  });
});

describe('Download colors and formats', capabilityTests, () => {
  it('keeps the original HDR colors and format by default', () => {
    const { colors, formats, color, format, outcome } = options(hdrCapabilities, hdrOriginal);
    expect(choices(colors)).toEqual(['HDR · Display P3 (original)', 'SDR · sRGB']);
    expect(color?.label).toBe('HDR · Display P3 (original)');
    expect(choices(formats)).toEqual(['AVIF', '(WebP)']);
    expect(format?.value).toBe('avif');
    expect(outcome(fullHd)).toMatchObject({ losses: [] });
    expect(selectors(outcome(fullHd))).toMatchObject({ range: 'hdr', gamut: 'p3', depth: '10' });
  });

  it('never turns HDR into SDR to satisfy a format', () => {
    const chosen = options(hdrCapabilities, hdrOriginal, { format: 'webp' });
    expect(chosen.color?.label).toBe('HDR · Display P3 (original)');
    expect(chosen.format?.value).toBe('avif');
    expect(chosen.replaced.map(({ label }) => label)).toEqual(['WebP']);
  });

  it('says when a new color replaces the format, and restores it with the color', () => {
    const capabilities = [qualified('AVIF', [photo], hdr), qualified('JPG', [photo])];
    const asked = { format: 'avif' };
    const sdr = options(capabilities, hdrOriginal, { ...asked, color: 'sdr:srgb' });
    expect(sdr.format?.value).toBe('jpg');
    expect(sdr.replaced.map(({ label }) => label)).toEqual(['AVIF']);
    const back = options(capabilities, hdrOriginal, { ...asked, color: 'hdr:p3' });
    expect(back.format?.value).toBe('avif');
    expect(back.replaced).toEqual([]);
  });

  it('lists the original color as unavailable when only the original has it', () => {
    const { colors, color, outcome } = options([qualified('WEBP', [photo])], hdrOriginal);
    expect(choices(colors)).toEqual(['(HDR · Display P3 (original))', 'SDR · sRGB']);
    expect(color?.label).toBe('SDR · sRGB');
    expect(outcome(fullHd)).toMatchObject({
      losses: ['Converted to SDR', 'Converted to sRGB colors', 'Reduced to 8-bit color'],
    });
  });

  it('refuses a size that this color is too small for, and keeps it for another one', () => {
    const small = { width: 1500, height: 1000 };
    const capabilities = [qualified('AVIF', [small], hdr), qualified('WEBP', [photo])];
    const inColor = (color: string) =>
      options(capabilities, hdrOriginal, { color }).outcome(fullHd).kind;
    expect(inColor('hdr:p3')).toBe('enlarges');
    expect(inColor('sdr:srgb')).toBe('available');
  });

  it('offers outputs that Asset starts to announce, without knowing them', () => {
    const { formats, outcome } = options(
      [qualified('PNG', [photo], { depth: bits(16) }), ...hdrCapabilities],
      hdrOriginal,
      { color: 'sdr:srgb', format: 'png' }
    );
    expect(choices(formats)).toContain('PNG');
    expect(selectors(outcome(fullHd))).toMatchObject({ format: 'png', depth: '16' });
  });

  it('offers nothing but the original when nothing can be transformed', () => {
    const only = options([originalOnly('PNG', [photo])]);
    expect(only.color).toBeUndefined();
    expect(only.formats).toEqual([]);
    expect(only.outcome(fullHd)).toMatchObject({ kind: 'unsupported' });
  });

  it('names an original whose colors are unknown', () => {
    const { colors, color } = options([qualified('JPG', [photo])], {
      ...sdrOriginal,
      range: null,
      gamut: null,
      depth: null,
      alpha: null,
    });
    expect(choices(colors)).toEqual(['(Unknown range · Unknown colors (original))', 'SDR · sRGB']);
    expect(color?.label).toBe('SDR · sRGB');
  });
});

describe('Download losses', capabilityTests, () => {
  const loss = (original: Partial<Original>, ...capabilities: DetailedAssetCapability[]) => {
    const outcome = options(capabilities, { ...sdrOriginal, ...original }).outcome(fullHd);
    return outcome.kind === 'available'
      ? { losses: outcome.losses, ...selectors(outcome) }
      : undefined;
  };

  it('keeps as much depth as Asset offers, without adding any', () => {
    const eight = qualified('PNG', [photo]);
    const sixteen = qualified('PNG', [photo], { depth: bits(16) });
    expect(loss({ format: 'png' }, sixteen, eight)).toMatchObject({ depth: '8', losses: [] });
    const deep = { format: 'png', depth: { kind: 'single', bits: 16 } } as const;
    expect(loss(deep, eight, sixteen)).toMatchObject({ depth: '16', losses: [] });
    expect(loss(deep, eight)).toMatchObject({ losses: ['Reduced to 8-bit color'] });
  });

  it('keeps an animation when the format can hold it', () => {
    const still = qualified('JPG', [photo]);
    const moving = qualified('WEBP', [photo], { motion: 'ANIMATED' });
    const original = { format: 'webp', motion: 'animated' } as const;
    expect(loss(original, still, moving)).toMatchObject({ motion: 'animated', losses: [] });
    expect(loss(original, still)).toMatchObject({ motion: 'static', losses: ['Still frame'] });
  });

  it('keeps transparency when the format can hold it', () => {
    const removed = qualified('PNG', [photo]);
    const binary = qualified('GIF', [photo], { alpha: 'BINARY' });
    const kept = qualified('PNG', [photo], { alpha: 'FRACTIONAL' });
    const original = { format: 'png', alpha: 'fractional' } as const;
    expect(loss(original, removed, binary, kept)).toMatchObject({
      transparency: 'preserve',
      losses: [],
    });
    expect(loss(original, removed, binary)).toMatchObject({
      format: 'gif',
      transparency: 'coerce',
      losses: ['Partial transparency removed'],
    });
    expect(loss(original, removed)).toMatchObject({
      transparency: 'coerce',
      losses: ['Transparency removed'],
    });
  });

  it('accepts a larger Source with transparency for an opaque original', () => {
    const small = { width: 1500, height: 1000 };
    // Asset refuses to preserve opacity from a Source that has transparency.
    expect(loss({}, qualified('JPG', [small, photo]))).toMatchObject({
      transparency: 'coerce',
      losses: [],
    });
  });

  it('leaves the depth to Asset when an output has a gain map', () => {
    const gainMap = { kind: 'GAIN_MAP', bits: null, baseBits: 8, mapBits: 8 } as const;
    const result = loss(
      { range: 'hdr', gamut: 'p3', depth: { kind: 'gain-map', baseBits: 8, mapBits: 8 } },
      qualified('JPG', [photo], { range: 'HDR', gamut: 'P3', depth: gainMap })
    );
    expect(result).toMatchObject({ range: 'hdr', losses: [] });
    expect(result).not.toHaveProperty('depth');
  });
});
