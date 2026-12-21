import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import type {} from '@vitest/browser-playwright';
import { ProfilePictureImage } from '../../src/components/profile/profile-picture';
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
  await cdp().send('Emulation.setEmulatedMedia', { features: [] });
});

it.each([
  undefined,
  'flex size-6 shrink-0 items-center justify-center object-cover text-xs font-medium text-white',
])(
  'preserves avatar dimensions and its accessible name through delayed success with class %s',
  componentTests,
  async (className) => {
    await page.viewport(1280, 800);
    const fixturePng = await createFixturePng();
    const session = cdp();
    // Hold delivery on the Vite test server until the loading presentation has been measured.
    const delayedToken = crypto.randomUUID();
    const failureToken = crypto.randomUUID();
    try {
      const view = render(
        <ProfilePictureImage
          profile={{
            id: 'ada',
            displayName: 'Ada Lovelace',
            picture: {
              id: 'delayed',
              url: `${DELAYED_IMAGE_PREFIX}${delayedToken}`,
            },
          }}
          className={className}
        />
      );
      const pending = screen.getByRole('img');
      const before = pending.getBoundingClientRect();
      const borderWidth = getComputedStyle(pending).borderWidth;
      expect(before.width).toBe(className ? 24 : 112);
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
      const release = await fetch(`${DELAYED_IMAGE_PREFIX}${delayedToken}/release`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: fixturePng,
      });
      expect(release.status).toBe(204);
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
      view.rerender(
        <ProfilePictureImage
          profile={{
            id: 'ada',
            displayName: 'Ada Lovelace',
            picture: { id: 'failure', url: `${DELAYED_IMAGE_PREFIX}${failureToken}` },
          }}
          className={className}
        />
      );
      await act(async () => vi.advanceTimersByTimeAsync(15000));
      expect(screen.getByRole('img').textContent).toBe('AL');
      expect(screen.getByRole('img').getBoundingClientRect().width).toBe(before.width);
    } finally {
      vi.useRealTimers();
      await Promise.all([
        fetch(`${DELAYED_IMAGE_PREFIX}${delayedToken}/abort`, { method: 'POST' }),
        fetch(`${DELAYED_IMAGE_PREFIX}${failureToken}/abort`, { method: 'POST' }),
      ]);
    }
  }
);
