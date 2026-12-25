import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import type {} from '@vitest/browser-playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { ProfilePicture } from '../../src/components/profile/profile-picture';
import { detectPictureDisplayEnvironment } from '../../src/features/public-profile';
import { profileQueryKey } from '../../src/features/profile-management/adapters/query';
import type { Profile } from '../../src/lib/api/user';
import '../../src/index.css';
import { componentTests } from '../helpers/tags';

const DELAYED_IMAGE_PREFIX = '/__test__/delayed-image/';

function createFixturePng(color = 'coral'): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Missing fixture canvas');
  context.fillStyle = color;
  context.fillRect(0, 0, 32, 32);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode fixture PNG'));
    }, 'image/png');
  });
}

afterEach(async () => {
  cleanup();
  Reflect.deleteProperty(globalThis, '__WALLPAPERDB_PICTURE_HDR_POLICY__');
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await cdp().send('Emulation.setEmulatedMedia', { features: [] });
});

function release(token: string, body: Blob) {
  return fetch(`${DELAYED_IMAGE_PREFIX}${token}/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body,
  });
}

function abort(token: string) {
  return fetch(`${DELAYED_IMAGE_PREFIX}${token}/abort`, { method: 'POST' });
}

it.each([
  ['profile', 112],
  ['menu', 24],
  ['filter', 40],
  ['contributor', 48],
] as const)(
  'preserves %s dimensions and its accessible name through delayed success of an old-storage picture',
  componentTests,
  async (slot, size) => {
    await page.viewport(1280, 800);
    const fixturePng = await createFixturePng();
    const session = cdp();
    // Hold delivery on the Vite test server until the loading presentation has been measured.
    const delayedToken = crypto.randomUUID();
    const failureToken = crypto.randomUUID();
    try {
      vi.stubEnv('VITE_ASSET_URL', `${DELAYED_IMAGE_PREFIX}${delayedToken}`);
      const view = render(
        <ProfilePicture
          profile={{ id: 'ada', displayName: 'Ada Lovelace', picture: { id: 'pic_delayed' } }}
          slot={slot}
        />
      );
      const pending = screen.getByRole('img');
      const before = pending.getBoundingClientRect();
      const borderWidth = getComputedStyle(pending).borderWidth;
      expect(before.width).toBe(size);
      expect(before.width).toBe(before.height);
      expect(Number.parseFloat(getComputedStyle(pending).borderRadius)).toBeGreaterThanOrEqual(
        before.width / 2
      );
      const spinner = pending.querySelector('svg');
      if (!spinner) throw new Error('Missing loading indicator');
      expect(getComputedStyle(spinner).animationName).toBe('spin');
      await session.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      });
      await expect.poll(() => getComputedStyle(spinner).animationName).toBe('none');
      expect(screen.getByRole('status').textContent).toBe('Loading profile picture');
      const { frameTree } = await session.send('Page.getFrameTree');
      const frames = [frameTree, ...(frameTree.childFrames ?? [])];
      const accessibility = await Promise.all(
        frames.map(({ frame }) =>
          session.send('Accessibility.getFullAXTree', { frameId: frame.id })
        )
      );
      expect(
        accessibility.some(({ nodes }) =>
          nodes.some((node) => !node.ignored && node.role?.value === 'status')
        )
      ).toBe(true);
      expect(
        screen.getByAltText("Ada Lovelace's profile picture").getAttribute('aria-hidden')
      ).toBe('true');
      const attempt = screen.getByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
      expect((await release(delayedToken, fixturePng)).status).toBe(204);
      await expect
        .element(page.getByRole('img', { name: "Ada Lovelace's profile picture" }))
        .toBeVisible();
      await expect.poll(() => screen.queryByRole('status')).toBeNull();
      expect(screen.getByAltText("Ada Lovelace's profile picture")).toBe(attempt);
      expect(attempt.complete && attempt.naturalWidth > 0).toBe(true);
      expect(getComputedStyle(attempt).opacity).toBe('1');
      const ready = screen.getByRole('img');
      expect(getComputedStyle(ready).backgroundColor).toBe('rgba(0, 0, 0, 0)');
      expect(ready.getBoundingClientRect().width).toBe(before.width);
      expect(ready.getBoundingClientRect().height).toBe(before.height);
      expect(ready.getBoundingClientRect().x).toBe(before.x);
      expect(getComputedStyle(ready).borderWidth).toBe(borderWidth);
      // A terminal failure uses the same dimensions and explains the fallback.
      vi.useFakeTimers();
      vi.stubEnv('VITE_ASSET_URL', `${DELAYED_IMAGE_PREFIX}${failureToken}`);
      view.rerender(
        <ProfilePicture
          profile={{ id: 'ada', displayName: 'Ada Lovelace', picture: { id: 'pic_failure' } }}
          slot={slot}
        />
      );
      await act(async () => vi.advanceTimersByTimeAsync(15000));
      expect(screen.getByRole('img').textContent).toBe('AL');
      expect(screen.getByRole('img').getBoundingClientRect().width).toBe(before.width);
    } finally {
      vi.useRealTimers();
      await Promise.all([abort(delayedToken), abort(failureToken)]);
    }
  }
);

describe('an Asset picture after the viewport crosses a breakpoint', componentTests, () => {
  async function showNarrowPicture() {
    const picture = await createFixturePng();
    const token = crypto.randomUUID();
    vi.stubEnv('VITE_ASSET_URL', `${DELAYED_IMAGE_PREFIX}${token}`);
    await page.viewport(400, 800);
    render(
      <ProfilePicture
        profile={{ id: 'ada', displayName: 'Ada Lovelace', picture: { id: 'asset_1' } }}
      />
    );
    await release(token, picture);
    await expect.poll(loadedWidth).toBe('88');
    return { picture, token };
  }
  const status = () => screen.queryByRole('status')?.textContent;
  function loadedWidth() {
    const image = screen.queryByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
    return image?.complete && image.naturalWidth > 0 && !status()
      ? new URL(image.currentSrc).searchParams.get('w')
      : null;
  }

  it('shows the loading status until the width for the new breakpoint is ready', async () => {
    const { picture, token } = await showNarrowPicture();
    await page.viewport(1280, 800);
    await expect.poll(status).toBe('Loading profile picture');
    await release(token, picture);
    await expect.poll(loadedWidth).toBe('104');
  });

  it('retries when the width for the new breakpoint fails', async () => {
    const { picture, token } = await showNarrowPicture();
    await page.viewport(1280, 800);
    await expect.poll(status).toBe('Loading profile picture');
    await release(token, new Blob(['unavailable']));
    await expect.poll(() => screen.queryByAltText("Ada Lovelace's profile picture")).toBeNull();
    expect(status()).toBe('Loading profile picture');
    await release(token, picture);
    await expect.poll(loadedWidth, { timeout: 5000 }).toBe('104');
  });
});

describe('an Asset picture that is replaced at the same URL', componentTests, () => {
  const owner: Profile = {
    id: 'ada',
    handle: 'ada',
    displayName: 'Ada Lovelace',
    biographyMarkdown: '',
    pictureAssetId: 'asset_1',
    pictureImportStatus: 'complete',
    version: 1,
    pictureUploadLimits: { maxBytes: 5242880, maxPixels: 16000000, maxDecodedBytes: 536870912 },
    createdAt: '2026-07-12T12:00:00.000Z',
    updatedAt: '2026-07-12T12:00:00.000Z',
  };
  async function serve(url: string, color: string) {
    const response = await fetch(url, { method: 'PUT', body: await createFixturePng(color) });
    expect(response.status).toBe(204);
  }
  /** The color each displayed picture paints, once it is ready. */
  function colors() {
    return screen
      .queryAllByAltText<HTMLImageElement>("Ada Lovelace's profile picture")
      .map((image) => {
        if (getComputedStyle(image).opacity !== '1') return 'loading';
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Missing canvas');
        context.drawImage(image, 0, 0);
        return Array.from(context.getImageData(1, 1, 1, 1).data.slice(0, 3)).join();
      });
  }
  /** Every request that asked whether a picture is still current. */
  const checks = (base: string) =>
    performance
      .getEntriesByType('resource')
      .filter((entry) => entry instanceof PerformanceResourceTiming)
      .filter(({ initiatorType, name }) => initiatorType === 'fetch' && name.includes(`${base}/`))
      .map(({ name }) => name);
  const red = '255,0,0';
  const blue = '0,0,255';

  it('shows the new picture in every slot, also in one that opens later', async () => {
    const base = `/__test__/replaceable-image/${crypto.randomUUID()}`;
    vi.stubEnv('VITE_ASSET_URL', base);
    await serve(base, 'rgb(255, 0, 0)');
    const client = new QueryClient();
    client.setQueryData(profileQueryKey(owner.id), owner, { updatedAt: 1000 });
    const pictures = (...places: string[]) => (
      <QueryClientProvider client={client}>
        <ProfilePicture profile={owner} slot="menu" />
        {places.map((place) => (
          <ProfilePicture key={place} profile={owner} />
        ))}
      </QueryClientProvider>
    );
    const view = render(pictures('page'));
    await expect.poll(colors).toEqual([red, red]);

    await serve(base, 'rgb(0, 0, 255)');
    act(() => {
      client.setQueryData(profileQueryKey(owner.id), { ...owner }, { updatedAt: 2000 });
    });
    // Rerender while the pictures are being checked.
    view.rerender(pictures('page'));
    await expect.poll(colors).toEqual([blue, blue]);
    expect(checks(base)).toEqual([...new Set(checks(base))]);
    view.rerender(pictures('page', 'preview'));
    await expect.poll(colors).toEqual([blue, blue, blue]);
  });
});

describe('an HDR Asset picture with an accepted policy', componentTests, () => {
  it('loads HDR when accepted and falls back to explicit SDR when the HDR request fails', async () => {
    const originalMatchMedia = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) => {
      const result = originalMatchMedia(query);
      if (query !== '(dynamic-range: high)') return result;
      return {
        media: query,
        matches: true,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    });
    const { browser, os } = detectPictureDisplayEnvironment({
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints,
      dynamicRangeHigh: true,
    });
    Reflect.set(globalThis, '__WALLPAPERDB_PICTURE_HDR_POLICY__', {
      accepted: [{ browser, os, format: 'avif', motion: 'static' }],
    });
    const picture = await createFixturePng('rgb(0, 128, 255)');
    const token = crypto.randomUUID();
    vi.stubEnv('VITE_ASSET_URL', `${DELAYED_IMAGE_PREFIX}${token}`);
    await page.viewport(1280, 800);
    render(
      <ProfilePicture
        profile={{
          id: 'ada',
          displayName: 'Ada Lovelace',
          picture: {
            id: 'asset_hdr_browser',
            hdr: { format: 'AVIF', motion: 'STATIC', gamut: 'REC2020' },
          },
        }}
        slot="menu"
      />
    );
    await expect
      .poll(() => {
        const src = screen
          .queryByAltText<HTMLImageElement>("Ada Lovelace's profile picture")
          ?.getAttribute('src');
        if (!src) return null;
        const parsed = new URL(src, location.origin);
        return `${parsed.pathname}${parsed.search}`;
      })
      .toBe(
        `${DELAYED_IMAGE_PREFIX}${token}/assets/asset_hdr_browser?w=24&h=24&format=avif&motion=static&range=hdr&gamut=rec2020`
      );
    await release(token, new Blob(['not-an-image']));
    await expect
      .poll(() => {
        const img = screen.queryByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
        return img?.getAttribute('src') ?? '';
      })
      .toContain('format=webp&range=sdr&gamut=srgb');
    await release(token, picture);
    await expect
      .poll(() => {
        const img = screen.queryByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
        return img?.complete && img.naturalWidth > 0 && !screen.queryByRole('status')
          ? new URL(img.currentSrc).search
          : null;
      })
      .toBe('?w=24&h=24&format=webp&range=sdr&gamut=srgb');
  });
});
