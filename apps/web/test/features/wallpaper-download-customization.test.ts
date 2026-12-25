import { describe, expect, it } from 'vitest';
import { deviceSizes } from '@/features/device-sizes';
import {
  downloadOptions,
  type EncodingRequest,
  type Original,
  parseCustomSize,
} from '@/features/wallpaper-download';
import type { DetailedAssetCapability } from '@/lib/graphql/types';
import { bits, qualified } from '../fixtures/asset-capabilities';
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
const hdrCapabilities = [
  qualified('WEBP', [photo]),
  qualified('AVIF', [photo], { depth: bits(12) }),
  qualified('AVIF', [photo], { range: 'HDR', gamut: 'P3', depth: bits(10) }),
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

describe('Custom sizes and fits', capabilityTests, () => {
  it('lists the extra device presets for expanded view', () => {
    expect(deviceSizes.map(({ device, more }) => [device, more.length])).toEqual([
      ['Desktop', 4],
      ['Ultrawide', 2],
      ['Phone', 2],
    ]);
  });

  it('parses custom size inputs with both axes, one axis, empty, or invalid text', () => {
    expect(parseCustomSize({ width: '1920', height: '1080' })).toEqual({
      kind: 'valid',
      size: { width: 1920, height: 1080 },
    });
    expect(parseCustomSize({ width: ' 1200 ', height: '' })).toEqual({
      kind: 'valid',
      size: { width: 1200 },
    });
    expect(parseCustomSize({ width: '', height: '900' })).toEqual({
      kind: 'valid',
      size: { height: 900 },
    });
    expect(parseCustomSize({ width: '  ', height: '' })).toEqual({ kind: 'empty' });
    for (const invalid of [
      { width: '0', height: '' },
      { width: '-100', height: '' },
      { width: '12.5', height: '' },
      { width: 'abc', height: '900' },
      { width: '1200', height: '0' },
    ])
      expect(parseCustomSize(invalid).kind).toBe('invalid');
  });

  it('derives the missing axis proportionally and omits fit from the URL', () => {
    const { outcome } = options([qualified('JPG', [photo])]);
    const byWidth = outcome({ width: 1200 });
    expect(byWidth).toMatchObject({ kind: 'available', width: 1200, height: 800, reshaped: false });
    expect(selectors(byWidth)).toMatchObject({ w: '1200', format: 'jpg' });
    expect(selectors(byWidth)).not.toHaveProperty('h');
    expect(selectors(byWidth)).not.toHaveProperty('fit');
    expect(selectors(byWidth)).not.toHaveProperty('padding');

    const byHeight = outcome({ height: 1000 });
    expect(byHeight).toMatchObject({
      kind: 'available',
      width: 1500,
      height: 1000,
      reshaped: false,
    });
    expect(selectors(byHeight)).toMatchObject({ h: '1000', format: 'jpg' });
    expect(selectors(byHeight)).not.toHaveProperty('w');
    expect(selectors(byHeight)).not.toHaveProperty('fit');

    expect(outcome({ width: 4000 })).toMatchObject({ kind: 'enlarges' });
    expect(
      options([qualified('JPG', [photo], {}, { maxWidth: 1600 })]).outcome({ width: 2000 })
    ).toMatchObject({ kind: 'unsupported', reason: 'limits' });
  });

  it.each([
    [
      'contain',
      { width: 1920, height: 1080, reshaped: true },
      { fit: 'contain', padding: '#000000' },
    ],
    ['cover', { width: 1920, height: 1080, reshaped: true }, { fit: 'cover' }],
    ['fill', { width: 1920, height: 1080, reshaped: true }, { fit: 'fill' }],
  ] as const)('computes exact target dimensions and query for %s fit', (fit, expected, query) => {
    const out = options([qualified('JPG', [photo])], sdrOriginal, { fit }).outcome(fullHd);
    expect(out).toMatchObject({ kind: 'available', fit, ...expected });
    expect(selectors(out)).toMatchObject({ w: '1920', h: '1080', ...query });
  });

  it('refuses enlargement for contain, cover, and fill even when inside fits', () => {
    const wide = { width: 5120, height: 1440 };
    expect(
      options([qualified('JPG', [photo])], sdrOriginal, { fit: 'inside' }).outcome(wide).kind
    ).toBe('available');
    for (const fit of ['contain', 'cover', 'fill'] as const)
      expect(options([qualified('JPG', [photo])], sdrOriginal, { fit }).outcome(wide).kind).toBe(
        'enlarges'
      );
  });

  it('marks matching-ratio sizes as not reshaped under cover and fill', () => {
    const out = options([qualified('JPG', [photo])], sdrOriginal, { fit: 'cover' }).outcome({
      width: 1500,
      height: 1000,
    });
    expect(out).toMatchObject({ kind: 'available', width: 1500, height: 1000, reshaped: false });
  });

  it('validates contain padding colors and transparent padding support', () => {
    const customPad = options([qualified('JPG', [photo])], sdrOriginal, {
      fit: 'contain',
      padding: '#1A2B3C',
    }).outcome(fullHd);
    expect(selectors(customPad)).toMatchObject({ fit: 'contain', padding: '#1a2b3c' });

    expect(
      options([qualified('JPG', [photo])], sdrOriginal, {
        fit: 'contain',
        padding: 'blue',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'padding-color' });

    expect(
      options([qualified('JPG', [photo])], sdrOriginal, {
        fit: 'contain',
        padding: 'transparent',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'padding' });

    const alphaPng = [
      qualified('PNG', [photo], { alpha: 'FRACTIONAL' }),
      qualified('PNG', [photo], { alpha: 'OPAQUE' }),
    ];
    const alphaOriginal: Original = { ...sdrOriginal, format: 'png', alpha: 'fractional' };
    const transparentPad = options(alphaPng, alphaOriginal, {
      fit: 'contain',
      padding: 'transparent',
    }).outcome(fullHd);
    expect(selectors(transparentPad)).toMatchObject({ fit: 'contain', padding: 'transparent' });
  });
});

describe('Advanced customization controls', capabilityTests, () => {
  it('lists announced gamuts and marks availability within the active range', () => {
    const sdrGamuts = [
      qualified('PNG', [photo], { gamut: 'SRGB' }),
      qualified('PNG', [photo], { gamut: 'P3' }),
    ];
    expect(choices(options(sdrGamuts).gamuts)).toEqual(['sRGB (original)', 'Display P3']);

    const hdrAndSdr = options(hdrCapabilities, hdrOriginal);
    expect(choices(hdrAndSdr.gamuts)).toEqual(['Display P3 (original)', '(sRGB)']);
  });

  it('allows explicit depth selection and refuses unsupported depth on a format', () => {
    const caps = [
      qualified('PNG', [photo], { depth: bits(8) }),
      qualified('PNG', [photo], { depth: bits(16) }),
      qualified('JPG', [photo], { depth: bits(8) }),
    ];
    const png16 = options(caps, { ...sdrOriginal, format: 'png' }, { format: 'png', depth: '16' });
    expect(choices(png16.depths)).toEqual(['Automatic', '8-bit (original)', '16-bit']);
    expect(selectors(png16.outcome(fullHd))).toMatchObject({ format: 'png', depth: '16' });

    const jpg16 = options(caps, { ...sdrOriginal, format: 'png' }, { format: 'jpg', depth: '16' });
    expect(choices(jpg16.depths)).toEqual(['Automatic', '8-bit (original)', '(16-bit)']);
    expect(jpg16.outcome(fullHd)).toEqual({ kind: 'unsupported', reason: 'depth' });
  });

  it('downloads a still frame or opaque file from an animated transparent original', () => {
    const animatedTransparentOriginal: Original = {
      ...sdrOriginal,
      format: 'webp',
      motion: 'animated',
      alpha: 'fractional',
    };
    const caps = [
      qualified('WEBP', [photo], { motion: 'ANIMATED', alpha: 'FRACTIONAL' }),
      qualified('WEBP', [photo], { motion: 'ANIMATED', alpha: 'OPAQUE' }),
      qualified('WEBP', [photo], { motion: 'STATIC', alpha: 'FRACTIONAL' }),
      qualified('WEBP', [photo], { motion: 'STATIC', alpha: 'OPAQUE' }),
      qualified('JPG', [photo], { motion: 'STATIC', alpha: 'OPAQUE' }),
    ];

    const stillOpaque = options(caps, animatedTransparentOriginal, {
      format: 'webp',
      motion: 'static',
      transparency: 'background',
      background: '#112233',
    });
    expect(choices(stillOpaque.motions)).toEqual(['Animated (original)', 'Still frame']);
    expect(choices(stillOpaque.transparencies)).toEqual([
      'Preserve (original)',
      'Background color',
      '(Discard)',
    ]);
    const out = stillOpaque.outcome(fullHd);
    expect(out).toMatchObject({
      kind: 'available',
      losses: ['Still frame', 'Transparency removed'],
    });
    expect(selectors(out)).toMatchObject({
      format: 'webp',
      motion: 'static',
      transparency: '#112233',
    });

    expect(
      options(caps, animatedTransparentOriginal, {
        format: 'jpg',
        motion: 'animated',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'motion' });

    expect(
      options(caps, animatedTransparentOriginal, {
        format: 'jpg',
        motion: 'static',
        transparency: 'preserve',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'transparency' });

    expect(
      options(caps, animatedTransparentOriginal, {
        format: 'webp',
        transparency: 'background',
        background: '#xyz',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'background-color' });

    const coercedJpg = options(caps, animatedTransparentOriginal, {
      format: 'jpg',
      motion: 'static',
      transparency: 'coerce',
    }).outcome(fullHd);
    expect(coercedJpg).toMatchObject({
      kind: 'available',
      losses: ['Still frame', 'Transparency removed'],
    });
    expect(selectors(coercedJpg)).toMatchObject({ transparency: 'coerce' });

    expect(
      options(caps, animatedTransparentOriginal, {
        format: 'webp',
        transparency: 'coerce',
      }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'transparency' });
  });

  it('preserves binary transparency on binary or fractional outputs', () => {
    const binaryOriginal: Original = { ...sdrOriginal, format: 'gif', alpha: 'binary' };
    const caps = [
      qualified('PNG', [photo], { alpha: 'FRACTIONAL' }),
      qualified('GIF', [photo], { alpha: 'BINARY' }),
      qualified('JPG', [photo], { alpha: 'OPAQUE' }),
    ];
    expect(
      options(caps, binaryOriginal, { format: 'png', transparency: 'preserve' }).outcome(fullHd)
    ).toMatchObject({ kind: 'available', losses: [] });
    expect(
      options(caps, binaryOriginal, { format: 'gif', transparency: 'preserve' }).outcome(fullHd)
    ).toMatchObject({ kind: 'available', losses: [] });
    expect(
      options(caps, binaryOriginal, { format: 'jpg', transparency: 'preserve' }).outcome(fullHd)
    ).toEqual({ kind: 'unsupported', reason: 'transparency' });
    expect(
      options([qualified('JPG', [photo])], sdrOriginal, { transparency: 'preserve' }).outcome(
        fullHd
      )
    ).toMatchObject({ kind: 'available' });
  });

  it('omits motion, transparency, depth, and gamut controls when they do not apply', () => {
    const stillOpaque = options([qualified('JPG', [photo])]);
    expect(stillOpaque.motions).toEqual([]);
    expect(stillOpaque.transparencies).toEqual([]);
    expect(stillOpaque.depths).toEqual([]);
    expect(stillOpaque.gamuts).toEqual([]);
  });
});
