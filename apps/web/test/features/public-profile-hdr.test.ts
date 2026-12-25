import {
  acceptsHdrProfilePicture,
  defaultPictureHdrPolicy,
  detectPictureDisplayEnvironment,
  normalizeProfilePictureHdr,
  parsePictureHdrPolicy,
  profilePictureImage,
  resolveProfilePicture,
  type PictureHdrPolicy,
  type ProfilePictureHdr,
} from '@/features/public-profile';
import { describe, expect, it } from 'vitest';
import { capabilityTests } from '../helpers/tags';

describe('Profile picture HDR support policy', capabilityTests, () => {
  it('accepts no browser and system combination by default', () => {
    expect(defaultPictureHdrPolicy.accepted).toEqual([]);
    const hdr: ProfilePictureHdr = { format: 'avif', motion: 'static', gamut: 'rec2020' };
    for (const browser of ['chrome', 'safari', 'edge', 'firefox', 'other'] as const) {
      for (const os of [
        'macos',
        'ipados',
        'ios',
        'windows',
        'android',
        'linux',
        'other',
      ] as const) {
        expect(acceptsHdrProfilePicture(hdr, { browser, os, dynamicRangeHigh: true })).toBe(false);
        expect(
          acceptsHdrProfilePicture(
            { ...hdr, motion: 'animated' },
            { browser, os, dynamicRangeHigh: true }
          )
        ).toBe(false);
      }
    }
  });

  it('classifies browsers and operating systems without consulting screen density', () => {
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'chrome', os: 'windows', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15',
        maxTouchPoints: 0,
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'safari', os: 'macos', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15',
        maxTouchPoints: 5,
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'safari', os: 'ipados', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Mobile/15E148 Safari/604.1',
        dynamicRangeHigh: false,
      })
    ).toEqual({ browser: 'safari', os: 'ios', dynamicRangeHigh: false });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Linux; Android 15; SM-S948B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'chrome', os: 'android', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:138.0) Gecko/20100101 Firefox/138.0',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'firefox', os: 'linux', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36 Edg/136.0.0.0',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'edge', os: 'windows', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Linux; Android 15; SM-S948B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'other', os: 'android', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent:
          'Mozilla/5.0 (Linux; Android 15; Pixel 9; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/136.0.0.0 Mobile Safari/537.36',
        dynamicRangeHigh: true,
      })
    ).toEqual({ browser: 'other', os: 'android', dynamicRangeHigh: true });
    expect(
      detectPictureDisplayEnvironment({
        userAgent: 'CustomAgent/1.0',
        dynamicRangeHigh: false,
      })
    ).toEqual({ browser: 'other', os: 'other', dynamicRangeHigh: false });
  });

  it('accepts still and animated HDR independently, requires an HDR display, and rejects SDR pictures', () => {
    const stillOnlyPolicy: PictureHdrPolicy = {
      accepted: [{ browser: 'safari', os: 'macos', format: 'avif', motion: 'static' }],
    };
    const animatedOnlyPolicy: PictureHdrPolicy = {
      accepted: [{ browser: 'chrome', os: 'windows', format: 'avif', motion: 'animated' }],
    };
    const stillHdr: ProfilePictureHdr = { format: 'avif', motion: 'static', gamut: 'p3' };
    const animatedHdr: ProfilePictureHdr = { format: 'avif', motion: 'animated', gamut: 'rec2020' };
    const safariHdr = { browser: 'safari', os: 'macos', dynamicRangeHigh: true } as const;
    const safariSdr = { browser: 'safari', os: 'macos', dynamicRangeHigh: false } as const;
    const chromeWinHdr = { browser: 'chrome', os: 'windows', dynamicRangeHigh: true } as const;

    expect(acceptsHdrProfilePicture(stillHdr, safariHdr, stillOnlyPolicy)).toBe(true);
    expect(acceptsHdrProfilePicture(animatedHdr, safariHdr, stillOnlyPolicy)).toBe(false);
    expect(acceptsHdrProfilePicture(stillHdr, safariSdr, stillOnlyPolicy)).toBe(false);
    expect(acceptsHdrProfilePicture(null, safariHdr, stillOnlyPolicy)).toBe(false);
    expect(acceptsHdrProfilePicture(undefined, safariHdr, stillOnlyPolicy)).toBe(false);
    expect(acceptsHdrProfilePicture(stillHdr, chromeWinHdr, stillOnlyPolicy)).toBe(false);

    expect(acceptsHdrProfilePicture(animatedHdr, chromeWinHdr, animatedOnlyPolicy)).toBe(true);
    expect(acceptsHdrProfilePicture(stillHdr, chromeWinHdr, animatedOnlyPolicy)).toBe(false);
  });

  it('validates policy overrides strictly and normalizes GraphQL and User API HDR descriptors', () => {
    expect(
      parsePictureHdrPolicy({
        accepted: [{ browser: 'Chrome', os: 'Linux', format: 'AVIF', motion: 'STATIC' }],
      })
    ).toEqual({
      accepted: [{ browser: 'chrome', os: 'linux', format: 'avif', motion: 'static' }],
    });
    expect(parsePictureHdrPolicy(null)).toBeUndefined();
    expect(parsePictureHdrPolicy({})).toBeUndefined();
    expect(parsePictureHdrPolicy({ accepted: 'chrome' })).toBeUndefined();
    expect(parsePictureHdrPolicy({ accepted: [null] })).toBeUndefined();
    expect(
      parsePictureHdrPolicy({
        accepted: [{ browser: 'unknown', os: 'linux', format: 'avif', motion: 'static' }],
      })
    ).toBeUndefined();

    expect(
      normalizeProfilePictureHdr({ format: 'AVIF', motion: 'STATIC', gamut: 'REC2020' })
    ).toEqual({ format: 'avif', motion: 'static', gamut: 'rec2020' });
    expect(
      normalizeProfilePictureHdr({ format: 'gif', motion: 'static', gamut: 'srgb' })
    ).toBeNull();
    expect(normalizeProfilePictureHdr(null)).toBeNull();
  });

  it.each([
    { slot: 'menu', sizes: '24px', widths: [24, 48, 72] },
    { slot: 'filter', sizes: '40px', widths: [40, 80, 120] },
    { slot: 'contributor', sizes: '48px', widths: [48, 96, 144] },
    {
      slot: 'profile',
      sizes: '(min-width: 40rem) 104px, 88px',
      widths: [88, 104, 176, 208, 264, 312],
    },
  ] as const)(
    'formats $slot HDR URLs at exact sizes preserving format, motion, and gamut',
    ({ slot, sizes, widths }) => {
      const hdr: ProfilePictureHdr = { format: 'avif', motion: 'static', gamut: 'rec2020' };
      const image = profilePictureImage('asset_hdr', slot, 'https://cdn.example/asset/', 0, hdr);
      const url = (width: number) =>
        `https://cdn.example/asset/assets/asset_hdr?w=${width}&h=${width}&format=avif&motion=static&range=hdr&gamut=rec2020`;
      expect(image.sizes).toBe(sizes);
      expect(image.srcSet?.split(', ')).toEqual(widths.map((width) => `${url(width)} ${width}w`));
      expect(image.src).toBe(url(widths[0]));

      const animated = profilePictureImage('asset_hdr', slot, '/asset', 2, {
        format: 'avif',
        motion: 'animated',
        gamut: 'p3',
      });
      expect(animated.src).toBe(
        `/asset/assets/asset_hdr?w=${widths[0]}&h=${widths[0]}&format=avif&motion=animated&range=hdr&gamut=p3#2`
      );
      expect(profilePictureImage('pic_1', slot, '/asset', 0, hdr)).toEqual({
        src: '/asset/profile-pictures/pic_1',
      });
    }
  );

  it('resolves HDR facts across public and owner profiles without leaking stale or removed pictures', () => {
    const publicHdr = { format: 'AVIF', motion: 'STATIC', gamut: 'P3' };
    const ownerHdr = { format: 'avif', motion: 'static', gamut: 'rec2020' };
    const projection = {
      id: 'owner',
      displayName: 'Public',
      version: 2,
      picture: { id: 'asset_1', hdr: publicHdr },
    };
    expect(resolveProfilePicture(projection, null).hdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'p3',
    });
    expect(
      resolveProfilePicture(projection, {
        id: 'owner',
        displayName: 'Owner',
        version: 2,
        pictureAssetId: 'asset_1',
        pictureHdr: ownerHdr,
      }).hdr
    ).toEqual({ format: 'avif', motion: 'static', gamut: 'rec2020' });
    // Authoritative owner without HDR never adopts stale public HDR facts.
    expect(
      resolveProfilePicture(projection, {
        id: 'owner',
        displayName: 'Owner',
        version: 2,
        pictureAssetId: 'asset_1',
        pictureHdr: null,
      }).hdr
    ).toBeNull();
    // Newer public projection wins over stale owner cache.
    expect(
      resolveProfilePicture(
        { ...projection, version: 3 },
        {
          id: 'owner',
          displayName: 'Owner',
          version: 2,
          pictureAssetId: 'asset_1',
          pictureHdr: null,
        }
      ).hdr
    ).toEqual({ format: 'avif', motion: 'static', gamut: 'p3' });
    // Never carries old HDR facts onto a different or removed owner picture.
    expect(
      resolveProfilePicture(projection, {
        id: 'owner',
        displayName: 'Owner',
        version: 3,
        pictureAssetId: 'asset_2',
        pictureHdr: null,
      }).hdr
    ).toBeNull();
    expect(
      resolveProfilePicture(projection, {
        id: 'owner',
        displayName: 'Owner',
        version: 3,
        pictureAssetId: null,
        pictureHdr: ownerHdr,
      }).hdr
    ).toBeNull();
  });
});
