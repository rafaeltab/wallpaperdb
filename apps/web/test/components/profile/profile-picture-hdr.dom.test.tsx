import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfilePicture } from '@/components/profile/profile-picture';
import {
  detectPictureDisplayEnvironment,
  type PictureHdrPolicy,
  type ProfilePictureSlot,
} from '@/features/public-profile';
import { componentTests } from '../../helpers/tags';

const policyKey = '__WALLPAPERDB_PICTURE_HDR_POLICY__';

function mockDynamicRange(initialHigh: boolean) {
  let matches = initialHigh;
  const listeners = new Set<() => void>();
  vi.stubGlobal('matchMedia', (query: string) => ({
    media: query,
    get matches() {
      return query === '(dynamic-range: high)' ? matches : false;
    },
    addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) => listeners.delete(listener),
  }));
  return {
    setHigh(next: boolean) {
      matches = next;
      for (const listener of listeners) listener();
    },
  };
}

function currentBrowserOs() {
  return detectPictureDisplayEnvironment({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    dynamicRangeHigh: true,
  });
}

function setPolicyOverride(policy: PictureHdrPolicy | undefined) {
  if (policy === undefined) Reflect.deleteProperty(globalThis, policyKey);
  else Reflect.set(globalThis, policyKey, policy);
}

describe('ProfilePicture HDR display and SDR fallback', componentTests, () => {
  const originalDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
  beforeEach(() => {
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
  });
  afterEach(() => {
    setPolicyOverride(undefined);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalDecode) Object.defineProperty(HTMLImageElement.prototype, 'decode', originalDecode);
    else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
    vi.useRealTimers();
  });

  const stillHdrProfile = {
    id: 'user_hdr',
    displayName: 'Ada Lovelace',
    picture: {
      id: 'asset_hdr_1',
      hdr: { format: 'AVIF' as const, motion: 'STATIC' as const, gamut: 'REC2020' as const },
    },
  };

  it('requests explicit SDR WebP with the default policy even on an HDR display without metadata fetches', () => {
    mockDynamicRange(true);
    const fetched = vi.spyOn(globalThis, 'fetch');
    render(<ProfilePicture profile={stillHdrProfile} slot="profile" />);
    const image = screen.getByAltText("Ada Lovelace's profile picture");
    expect(image.getAttribute('src')).toBe(
      '/asset/assets/asset_hdr_1?w=88&h=88&format=webp&range=sdr&gamut=srgb'
    );
    expect(image.getAttribute('srcset')).not.toContain('range=hdr');
    expect(fetched).not.toHaveBeenCalled();
  });

  it.each([
    ['menu', 24],
    ['filter', 40],
    ['contributor', 48],
    ['profile', 88],
  ] as const)(
    'requests HDR AVIF at the exact %s sizes when the policy accepts still HDR on an HDR display',
    (slot: ProfilePictureSlot, smallestWidth: number) => {
      mockDynamicRange(true);
      const { browser, os } = currentBrowserOs();
      setPolicyOverride({ accepted: [{ browser, os, format: 'avif', motion: 'static' }] });
      const fetched = vi.spyOn(globalThis, 'fetch');

      render(<ProfilePicture profile={stillHdrProfile} slot={slot} />);
      const image = screen.getByAltText("Ada Lovelace's profile picture");
      expect(image.getAttribute('src')).toBe(
        `/asset/assets/asset_hdr_1?w=${smallestWidth}&h=${smallestWidth}&format=avif&motion=static&range=hdr&gamut=rec2020`
      );
      expect(image.getAttribute('srcset')).toContain(
        `w=${smallestWidth * 3}&h=${smallestWidth * 3}&format=avif&motion=static&range=hdr&gamut=rec2020 ${smallestWidth * 3}w`
      );
      expect(fetched).not.toHaveBeenCalled();
    }
  );

  it('requests explicit SDR WebP for an HDR picture on an SDR display and reacts when HDR display capability turns on', () => {
    const display = mockDynamicRange(false);
    const { browser, os } = currentBrowserOs();
    setPolicyOverride({ accepted: [{ browser, os, format: 'avif', motion: 'static' }] });

    render(<ProfilePicture profile={stillHdrProfile} slot="menu" />);
    expect(screen.getByAltText("Ada Lovelace's profile picture").getAttribute('src')).toBe(
      '/asset/assets/asset_hdr_1?w=24&h=24&format=webp&range=sdr&gamut=srgb'
    );
    act(() => display.setHigh(true));
    expect(screen.getByAltText("Ada Lovelace's profile picture").getAttribute('src')).toBe(
      '/asset/assets/asset_hdr_1?w=24&h=24&format=avif&motion=static&range=hdr&gamut=rec2020'
    );
  });

  it('keeps animated HDR on explicit SDR when only still HDR is accepted, and enables animated HDR separately', () => {
    mockDynamicRange(true);
    const { browser, os } = currentBrowserOs();
    const animatedOwner = {
      id: 'user_anim',
      displayName: 'Grace Hopper',
      pictureAssetId: 'asset_anim_1',
      pictureHdr: { format: 'avif' as const, motion: 'animated' as const, gamut: 'p3' as const },
    };

    setPolicyOverride({ accepted: [{ browser, os, format: 'avif', motion: 'static' }] });
    const view = render(<ProfilePicture profile={animatedOwner} slot="menu" />);
    expect(screen.getByAltText("Grace Hopper's profile picture").getAttribute('src')).toBe(
      '/asset/assets/asset_anim_1?w=24&h=24&format=webp&range=sdr&gamut=srgb'
    );

    setPolicyOverride({ accepted: [{ browser, os, format: 'avif', motion: 'animated' }] });
    view.rerender(<ProfilePicture profile={animatedOwner} slot="menu" />);
    expect(screen.getByAltText("Grace Hopper's profile picture").getAttribute('src')).toBe(
      '/asset/assets/asset_anim_1?w=24&h=24&format=avif&motion=animated&range=hdr&gamut=p3'
    );
  });

  it('never requests an SDR picture as HDR even when the policy accepts HDR', () => {
    mockDynamicRange(true);
    const { browser, os } = currentBrowserOs();
    setPolicyOverride({
      accepted: [
        { browser, os, format: 'avif', motion: 'static' },
        { browser, os, format: 'webp', motion: 'static' },
      ],
    });
    render(
      <ProfilePicture
        profile={{
          id: 'user_sdr',
          displayName: 'Ada Lovelace',
          picture: { id: 'asset_sdr_1', hdr: null },
        }}
        slot="contributor"
      />
    );
    expect(screen.getByAltText("Ada Lovelace's profile picture").getAttribute('src')).toBe(
      '/asset/assets/asset_sdr_1?w=48&h=48&format=webp&range=sdr&gamut=srgb'
    );
  });

  it('falls back immediately to explicit SDR when HDR fails and preserves bounded SDR retries and focus recovery', async () => {
    vi.useFakeTimers();
    mockDynamicRange(true);
    const { browser, os } = currentBrowserOs();
    setPolicyOverride({ accepted: [{ browser, os, format: 'avif', motion: 'static' }] });

    render(<ProfilePicture profile={stillHdrProfile} slot="menu" />);
    const hdrImage = screen.getByAltText("Ada Lovelace's profile picture");
    expect(hdrImage.getAttribute('src')).toContain('range=hdr');

    fireEvent.error(hdrImage);
    const sdrImage = screen.getByAltText("Ada Lovelace's profile picture");
    expect(sdrImage.getAttribute('src')).toBe(
      '/asset/assets/asset_hdr_1?w=24&h=24&format=webp&range=sdr&gamut=srgb'
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');

    // SDR gets the full bounded retry schedule before falling back to initials.
    for (const delay of [1000, 2000, 4000]) {
      fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
      expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      expect(screen.getByAltText("Ada Lovelace's profile picture").getAttribute('src')).toBe(
        '/asset/assets/asset_hdr_1?w=24&h=24&format=webp&range=sdr&gamut=srgb'
      );
    }
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');

    // Focus recovery tries HDR again and can succeed on SDR fallback.
    fireEvent(window, new Event('focus'));
    expect(screen.getByAltText("Ada Lovelace's profile picture").getAttribute('src')).toContain(
      'range=hdr'
    );
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    const recoveredSdr = screen.getByAltText("Ada Lovelace's profile picture");
    expect(recoveredSdr.getAttribute('src')).toContain('range=sdr');
    await act(async () => fireEvent.load(recoveredSdr));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(recoveredSdr).not.toHaveClass('opacity-0');
  });
});
