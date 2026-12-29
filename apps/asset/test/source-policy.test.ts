import { describe, expect, it } from 'vitest';
import { parseAuthority } from '../src/authority.js';
import { initialSourcePolicies, withoutHdrToolModels } from '../src/capabilities/sources/index.js';
import { authorityFixture } from './fixtures/authority.js';
import { functionalDetailTests } from './helpers/tags.js';

describe('typed Source admission configuration', functionalDetailTests, () => {
  it('requires explicit per-type admission and fingerprints prospective policy edits', () => {
    const raw = authorityFixture();
    const authority = parseAuthority(raw);
    expect(authority.assetTypes.wallpaper).toMatchObject({
      maxActiveSources: 16,
      maxCandidates: 2,
      aspectRatioTolerance: 0.03,
      admission: {
        maxBytes: 52428800,
        maxPixels: 100000000,
        maxAxis: 20000,
        sourceModels: ['sdr-jpeg', 'sdr-png', 'sdr-webp'],
      },
    });
    expect(authority.assetTypes.picture).toMatchObject({
      maxActiveSources: 1,
      admission: { maxBytes: 5242880, squareSize: 512 },
    });
    const changed = structuredClone(raw);
    changed.assetTypes.wallpaper.admission.maxBytes = 1024;
    expect(parseAuthority(changed).identity).not.toBe(authority.identity);
    expect(() => parseAuthority({ ...raw, assetTypes: { wallpaper: {} } })).toThrow();
  });
});

it(
  'activates a tolerance edit as a distinct effective policy and rejects invalid tolerances',
  functionalDetailTests,
  () => {
    const raw = authorityFixture(),
      original = parseAuthority(raw);
    raw.assetTypes.wallpaper.aspectRatioTolerance = 0.02;
    expect(parseAuthority(raw).identity).not.toBe(original.identity);
    for (const tolerance of [-0.01, 1.01, Infinity, NaN]) {
      expect(() =>
        parseAuthority({
          ...raw,
          assetTypes: {
            ...raw.assetTypes,
            wallpaper: { ...raw.assetTypes.wallpaper, aspectRatioTolerance: tolerance },
          },
        })
      ).toThrow();
    }
  }
);

it('offers gain-map JPEG but no HDR AVIF without the HDR tools', functionalDetailTests, () => {
  const { picture } = initialSourcePolicies;
  expect(withoutHdrToolModels(picture)).toEqual({
    ...picture,
    admission: {
      ...picture.admission,
      sourceModels: [
        'sdr-webp',
        'animated-sdr-webp',
        'gain-map-iso-jpeg',
        'gain-map-ultra-hdr-jpeg',
        'gain-map-apple-jpeg',
        'gain-map-apple-maker-note-jpeg',
      ],
    },
  });
});

it(
  'keeps picture configuration canonical while allowing configured square dimensions and limits',
  functionalDetailTests,
  () => {
    const raw = authorityFixture();
    const picture = raw.assetTypes.picture;
    for (const invalid of [
      { ...picture, maxActiveSources: 2 },
      { ...picture, operations: ['add', 'replace-one'] },
      { ...picture, admission: { ...picture.admission, squareSize: undefined } },
      { ...picture, admission: { ...picture.admission, sourceModels: ['sdr-png'] } },
    ]) {
      expect(() =>
        parseAuthority({ ...raw, assetTypes: { ...raw.assetTypes, picture: invalid } })
      ).toThrow();
    }
    const configured = {
      ...picture,
      admission: {
        ...picture.admission,
        squareSize: 1024,
        maxAxis: 1024,
        maxPixels: 1048576,
        maxBytes: 10485760,
      },
    };
    expect(
      parseAuthority({ ...raw, assetTypes: { ...raw.assetTypes, picture: configured } }).assetTypes
        .picture
    ).toMatchObject(configured);

    const gainMapModels = [
      'gain-map-iso-jpeg',
      'gain-map-ultra-hdr-jpeg',
      'gain-map-apple-jpeg',
      'gain-map-apple-maker-note-jpeg',
    ] as const;
    const withGainMaps = {
      ...raw.assetTypes.wallpaper,
      admission: {
        ...raw.assetTypes.wallpaper.admission,
        sourceModels: [...raw.assetTypes.wallpaper.admission.sourceModels, ...gainMapModels],
      },
    };
    expect(
      parseAuthority({ ...raw, assetTypes: { ...raw.assetTypes, wallpaper: withGainMaps } })
        .assetTypes.wallpaper?.admission.sourceModels
    ).toEqual(expect.arrayContaining([...gainMapModels]));
    const pictureModels = (sourceModels: readonly string[]) =>
      parseAuthority({
        ...raw,
        assetTypes: {
          ...raw.assetTypes,
          picture: { ...picture, admission: { ...picture.admission, sourceModels } },
        },
      }).assetTypes.picture?.admission.sourceModels;
    expect(pictureModels(['sdr-webp', ...gainMapModels])).toEqual(['sdr-webp', ...gainMapModels]);
    // Every gain-map crop is written as the ISO model, so the others are useless without it.
    expect(pictureModels(['sdr-webp', 'gain-map-iso-jpeg'])).toHaveLength(2);
    expect(() => pictureModels(['sdr-webp', 'gain-map-apple-jpeg'])).toThrow('gain-map-iso-jpeg');
  }
);
