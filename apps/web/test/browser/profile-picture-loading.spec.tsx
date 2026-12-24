import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import type {} from '@vitest/browser-playwright';
import { ProfilePicture } from '../../src/components/profile/profile-picture';
import '../../src/index.css';
import { componentTests } from '../helpers/tags';

const DELAYED_IMAGE_PREFIX = '/__test__/delayed-image/';

function createFixturePng(): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Missing fixture canvas');
  context.fillStyle = 'coral';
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
