import { describe, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import {
  initialRenditionLimits,
  initialReuseQualityGate,
  resolveMaterialization,
} from '../src/capabilities/sources/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { capabilityTests, functionalDetailTests } from './helpers/tags.js';

const settings = { limits: initialRenditionLimits, reuse: initialReuseQualityGate };
const resolve = (renditions: readonly Record<string, unknown>[], current = settings) =>
  resolveMaterialization({ types: { wallpaper: renditions }, ...current });
const valid = (resolution: ReturnType<typeof resolveMaterialization>) => {
  if (resolution.kind !== 'valid') throw new Error(resolution.reason);
  return resolution;
};

describe('materialization target activation', capabilityTests, () => {
  it('normalizes equivalent requests to one canonical identity with explicit defaults', () => {
    const short = valid(resolve([{ w: 1920, h: '1080', range: 'sdr' }]));
    const long = valid(resolve([{ range: 'sdr', height: 1080, width: '1920' }]));
    const identity =
      '{"depth":"auto","fit":"none","format":"preserve","gamut":"preserve","height":1080,' +
      '"motion":"preserve","range":"sdr","transparency":"preserve","width":1920}';
    expect(short.targets.wallpaper?.map((target) => target.identity)).toEqual([identity]);
    expect(long.targets.wallpaper?.map((target) => target.identity)).toEqual([identity]);
    expect(long.fingerprint).toBe(short.fingerprint);
  });

  it('keeps omitted depth distinct from preserved depth and canonicalizes colors', () => {
    const depths = valid(resolve([{ w: 800, depth: 'preserve' }, { w: 800 }]));
    expect(depths.targets.wallpaper?.map((target) => target.request.depth)).toEqual([
      'auto',
      'preserve',
    ]);
    const colors = resolve([
      { w: 800, fit: 'contain', padding: 'rgb(255,170,0)' },
      { w: 800, fit: 'contain', padding: '#FFAA00' },
    ]);
    expect(colors).toEqual({
      kind: 'invalid',
      reason: 'wallpaper materialization rendition 2 repeats rendition 1',
    });
    const contained = valid(resolve([{ w: 800, fit: 'contain', padding: '#FFAA00' }]));
    expect(contained.targets.wallpaper?.[0]?.identity).toContain('"padding":"#ffaa00"');
  });

  it('rejects a duplicate equivalent entry with the positions it repeats', () => {
    expect(
      resolve([
        { w: 800, h: 600 },
        { format: 'preserve', width: '800', height: 600 },
      ])
    ).toEqual({
      kind: 'invalid',
      reason: 'wallpaper materialization rendition 2 repeats rendition 1',
    });
  });

  it('rejects malformed and unsupported requests with the parser reason', () => {
    expect(resolve([{ w: 800 }, { w: 800, format: 'tiff' }])).toEqual({
      kind: 'invalid',
      reason: 'wallpaper materialization rendition 2: format is not supported',
    });
    expect(resolve([{ size: 800 }])).toEqual({
      kind: 'invalid',
      reason: 'wallpaper materialization rendition 1: size is not a Rendition selector',
    });
    expect(resolve([{ w: 1.5 }])).toMatchObject({ kind: 'invalid' });
    expect(resolve([{ w: 7681 }])).toEqual({
      kind: 'invalid',
      reason: 'wallpaper materialization rendition 1: exceeds the Rendition processing limits',
    });
    expect(resolve([{ w: 7680, h: 7680 }])).toMatchObject({ kind: 'invalid' });
    expect(resolve([{ h: 7681 }])).toMatchObject({ kind: 'invalid' });
  });

  it('changes the revision only for relevant requests and processing support', () => {
    const base = valid(resolve([{ w: 800 }, { w: 400 }])).fingerprint;
    expect(valid(resolve([{ w: 400 }, { w: 800 }])).fingerprint).toBe(base);
    expect(valid(resolve([{ w: 800 }, { w: 401 }])).fingerprint).not.toBe(base);
    expect(
      valid(
        resolve([{ w: 800 }, { w: 400 }], {
          ...settings,
          limits: { ...settings.limits, timeoutMs: 1000 },
        })
      ).fingerprint
    ).not.toBe(base);
    expect(
      valid(
        resolve([{ w: 800 }, { w: 400 }], {
          ...settings,
          reuse: { ...settings.reuse, lossyMaxPsnrLossDb: 0.1 },
        })
      ).fingerprint
    ).not.toBe(base);
    const otherType = resolveMaterialization({
      types: { wallpaper: [{ w: 800 }, { w: 400 }], picture: [] },
      ...settings,
    });
    expect(valid(otherType).fingerprint).toBe(base);
  });
});

describe('materialization authority', functionalDetailTests, () => {
  const wallpaperPairs = [
    [3840, 2160],
    [2560, 1440],
    [1920, 1080],
    [1600, 900],
    [1280, 720],
    [5120, 2160],
    [3440, 1440],
    [2560, 1080],
    [1440, 3200],
    [1080, 2400],
    [1080, 1920],
    [720, 1280],
  ] as const;
  const pictureSizes = [24, 40, 48, 72, 80, 88, 96, 104, 120, 144, 176, 208, 264, 312];
  const hdr = { format: 'inherit', range: 'hdr', gamut: 'inherit' };

  it('ships the exact initial wallpaper and picture arrays', () => {
    const raw = authorityFixture();
    expect(raw.assetTypes.wallpaper.materialization.renditions).toEqual([
      ...wallpaperPairs.flatMap(([w, h]) => [
        { w, h, format: 'inherit', range: 'sdr', gamut: 'srgb' },
        { w, h, ...hdr },
      ]),
      { w: 'inherit', h: 'inherit', format: 'inherit', range: 'sdr', gamut: 'srgb' },
    ]);
    expect(raw.assetTypes.picture.materialization.renditions).toEqual(
      pictureSizes.flatMap((size) => [
        { w: size, h: size, format: 'webp', range: 'sdr', gamut: 'srgb' },
        { w: size, h: size, ...hdr },
      ])
    );
    const authority = parseAuthority(raw);
    expect(authority.materialization.targets.wallpaper).toHaveLength(25);
    expect(authority.materialization.targets.picture).toHaveLength(28);
    expect(authority.materialization.revision).toMatch(/^[a-f0-9]{64}$/);
  });

  it('refuses configuration that cannot be activated', () => {
    const raw = authorityFixture();
    raw.assetTypes.picture.materialization.renditions.push({
      w: 24,
      h: 24,
      format: 'webp',
      range: 'sdr',
      gamut: 'srgb',
    });
    expect(() => parseAuthority(raw)).toThrow(
      'picture materialization rendition 29 repeats rendition 1'
    );
  });

  it('keeps the materialization revision for irrelevant edits but not the configuration identity', () => {
    const raw = authorityFixture();
    const original = parseAuthority(raw);
    raw.delivery.pollMs = 21;
    raw.assetTypes.wallpaper.maxActiveSources = 15;
    const irrelevant = parseAuthority(raw);
    expect(irrelevant.materialization.revision).toBe(original.materialization.revision);
    expect(irrelevant.identity).not.toBe(original.identity);
    raw.assetTypes.wallpaper.materialization.renditions.pop();
    const relevant = parseAuthority(raw);
    expect(relevant.materialization.revision).not.toBe(original.materialization.revision);
    const omitted = authorityFixture() as Record<string, unknown> & {
      assetTypes: Record<string, Record<string, unknown>>;
    };
    delete omitted.assetTypes.wallpaper?.materialization;
    expect(parseAuthority(omitted).materialization.targets.wallpaper).toEqual([]);
  });
});
