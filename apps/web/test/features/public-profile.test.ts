import { resolveProfileContent } from '@/features/public-profile';
import { expect, it } from 'vitest';
import {
  canonicalProfileOutcome,
  embeddedWallpaperState,
  projectionRetryDelay,
  profileInitials,
  profileFallbackColor,
  profilePictureImage,
  resolveProfilePicture,
} from '@/features/public-profile';
import { capabilityTests } from '../helpers/tags';

it('returns explicit canonical, missing, and redirect outcomes', capabilityTests, () => {
  const profile = { id: 'owner' };
  expect(canonicalProfileOutcome(null, 'alias')).toEqual({ kind: 'missing' });
  expect(canonicalProfileOutcome({ profile, canonicalHandle: 'ada' }, 'alias')).toEqual({
    kind: 'redirect',
    handle: 'ada',
  });
  expect(canonicalProfileOutcome({ profile, canonicalHandle: 'ada' }, 'ada')).toEqual({
    kind: 'profile',
    profile,
  });
  expect(canonicalProfileOutcome({ profile, canonicalHandle: 'ada' })).toEqual({
    kind: 'redirect',
    handle: 'ada',
  });
});
it(
  'retries missing projections but never retries a different owner or admission denial',
  capabilityTests,
  () => {
    expect(embeddedWallpaperState(null, 'a', 'owner')).toMatchObject({
      retryable: true,
      available: false,
    });
    expect(
      embeddedWallpaperState({ wallpaperId: 'a', profileId: 'other', asset: {} }, 'a', 'owner')
    ).toMatchObject({ retryable: false, available: false });
    expect(
      embeddedWallpaperState({ wallpaperId: 'a', profileId: 'owner', asset: {} }, 'a', 'owner')
    ).toMatchObject({ retryable: false, available: true });
    expect(
      embeddedWallpaperState({ wallpaperId: 'a', profileId: 'owner', asset: null }, 'a', 'owner')
    ).toMatchObject({ retryable: true, available: false });
    expect(projectionRetryDelay(0, false)).toBe(1000);
    expect(projectionRetryDelay(2, false)).toBe(4000);
    expect(projectionRetryDelay(3, false)).toBeUndefined();
    expect(projectionRetryDelay(0, true)).toBeUndefined();
  }
);
it(
  'uses newer owner pictures and names while respecting newer public projections',
  capabilityTests,
  () => {
    const projection = {
      id: 'owner',
      displayName: 'Public',
      version: 3,
      picture: { id: 'public' },
    };
    const owner = {
      id: 'owner',
      displayName: 'Owner',
      version: 4,
      pictureAssetId: 'owner-picture',
    };
    const publicPicture = { displayName: 'Public', pictureId: 'public' };
    expect(resolveProfilePicture(projection, owner)).toMatchObject({
      displayName: 'Owner',
      pictureId: 'owner-picture',
    });
    expect(resolveProfilePicture({ ...projection, version: 5 }, owner)).toMatchObject(
      publicPicture
    );
    expect(resolveProfilePicture(projection, { ...owner, id: 'other' })).toMatchObject(
      publicPicture
    );
    expect(
      resolveProfilePicture(projection, { ...owner, pictureAssetId: null }).pictureId
    ).toBeNull();
  }
);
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
  'offers the $slot slot only its own widths as square SDR sRGB WebP',
  capabilityTests,
  ({ slot, sizes, widths }) => {
    const image = profilePictureImage('asset_1', slot, 'https://cdn.example/asset/');
    const url = (width: number) =>
      `https://cdn.example/asset/assets/asset_1?w=${width}&h=${width}&format=webp&range=sdr&gamut=srgb`;
    expect(image.sizes).toBe(sizes);
    expect(image.srcSet?.split(', ')).toEqual(widths.map((width) => `${url(width)} ${width}w`));
    expect(image.src).toBe(url(widths[0]));
  }
);
it('loads a picture from the old storage as one file at its old URL', capabilityTests, () => {
  expect(profilePictureImage('pic_1', 'menu', '/asset')).toEqual({
    src: '/asset/profile-pictures/pic_1',
  });
});
it('renders deterministic initials and fallback colors', capabilityTests, () => {
  expect(profileInitials('  Ada  Byron ')).toBe('AB');
  expect(profileInitials('')).toBe('?');
  expect(profileFallbackColor('owner')).toBe(profileFallbackColor('owner'));
  expect(profileFallbackColor('other')).not.toBe(profileFallbackColor('owner'));
});

it(
  'uses owner content only when identity matches and its version is at least as recent',
  capabilityTests,
  () => {
    const profile = { id: 'a', version: 2, biographyMarkdown: 'public' };
    const owner = { id: 'a', version: 3, biographyMarkdown: 'owner' };
    expect(resolveProfileContent(profile, owner)).toBe(owner);
    expect(resolveProfileContent(profile, { ...owner, id: 'b' })).toBe(profile);
    expect(resolveProfileContent(profile, { ...owner, version: 1 })).toBe(profile);
    expect(resolveProfileContent(profile, null)).toBe(profile);
  }
);
