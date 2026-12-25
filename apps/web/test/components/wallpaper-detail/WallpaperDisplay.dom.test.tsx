import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WallpaperDisplay } from '@/components/wallpaper-detail';
import type { AssetCapability, WallpaperAsset } from '@/lib/graphql/types';
import { componentTests } from '../../helpers/tags';

const url = 'https://asset.example/assets/asset_a';
const coverage = [{ width: 3840, height: 2160 }];
const webp: AssetCapability = {
  kind: 'QUALIFIED',
  format: 'WEBP',
  range: 'SDR',
  gamut: 'SRGB',
  coverage,
};
const original: AssetCapability = { ...webp, kind: 'ORIGINAL_ONLY', format: 'PNG' };
const asset: WallpaperAsset = { url, capabilities: [webp] };

const problem = (status: number, name: string, headers = {}) =>
  new Response(
    JSON.stringify({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
    }),
    { status, headers: { 'Content-Type': 'application/problem+json', ...headers } }
  );
const delivery = vi.fn<typeof fetch>();
const image = () => screen.getByAltText('Wallpaper 3840×2160');
const fail = () => act(async () => fireEvent.error(image()));
const wait = (milliseconds: number) => act(async () => vi.advanceTimersByTimeAsync(milliseconds));

describe('WallpaperDisplay', componentTests, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', delivery);
    delivery.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows explicit SDR images up to 4K once they have loaded', () => {
    render(<WallpaperDisplay asset={asset} />);

    expect(image().getAttribute('srcset')).toContain(
      `${url}?w=3840&h=2160&fit=inside&format=webp&range=sdr&gamut=srgb&motion=static&transparency=coerce 3840w`
    );
    expect(screen.getByTestId('wallpaper-skeleton')).toBeInTheDocument();
    fireEvent.load(image());
    expect(screen.queryByTestId('wallpaper-skeleton')).not.toBeInTheDocument();
    expect(image()).not.toHaveClass('opacity-0');
    expect(delivery).not.toHaveBeenCalled();
  });

  it('shows the original of an Asset that only has originals', () => {
    render(<WallpaperDisplay asset={{ url, capabilities: [original] }} />);

    expect(image()).toHaveAttribute('src', url);
    expect(image()).not.toHaveAttribute('srcset');
  });

  it('offers a retry after a temporary failure and recovers', async () => {
    delivery.mockImplementation(async () => new Response(null, { status: 502 }));
    render(<WallpaperDisplay asset={asset} />);

    await fail();
    expect(screen.getByRole('alert')).toHaveTextContent('temporarily unavailable');
    const failed = image();
    fireEvent.click(screen.getByRole('button', { name: 'Try image again' }));
    expect(image()).not.toBe(failed);
    expect(image()).toHaveAttribute('srcset', failed.getAttribute('srcset'));
    expect(screen.getByRole('button', { name: 'Try image again' })).toBeDisabled();
    fireEvent.load(image());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(image()).toBeVisible();
  });

  it('retries by itself no sooner than Asset asks', async () => {
    delivery.mockImplementation(async () =>
      problem(503, 'processing-unavailable', { 'Retry-After': '5' })
    );
    render(<WallpaperDisplay asset={asset} />);

    await fail();
    const failed = image();
    await wait(4999);
    expect(image()).toBe(failed);
    await wait(1);
    expect(image()).not.toBe(failed);
  });

  it('keeps offering a retry after the last automatic one', async () => {
    delivery.mockRejectedValue(new TypeError('Failed to fetch'));
    render(<WallpaperDisplay asset={asset} />);

    for (const delay of [1000, 3000, 9000]) {
      await fail();
      await wait(delay);
    }
    await fail();
    const failed = image();
    await wait(60000);
    expect(image()).toBe(failed);
    expect(screen.getByRole('button', { name: 'Try image again' })).toBeEnabled();
  });

  it.each([
    [503, 'metadata-pending'],
    [422, 'source-uninspectable'],
    [422, 'unsupported-rendition'],
    [500, 'inspection-failed'],
  ])('shows the original when no Rendition exists: %s %s', async (status, name) => {
    delivery.mockResolvedValue(problem(status, name));
    render(<WallpaperDisplay asset={asset} />);

    await fail();
    expect(image()).toHaveAttribute('src', url);
    expect(image()).not.toHaveAttribute('srcset');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    [404, 'asset-not-found', 'This image is no longer available.'],
    [422, 'source-uninspectable', "This image can't be read."],
    [500, 'processing-failed', 'Processing this image failed.'],
    [422, 'unsupported-rendition', "This image can't be delivered."],
  ])('offers no retry when an original ends in %s %s', async (status, name, message) => {
    delivery.mockResolvedValue(problem(status, name));
    render(<WallpaperDisplay asset={{ url, capabilities: [original] }} />);

    await fail();
    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('leaves nothing running when it goes away', async () => {
    delivery.mockRejectedValue(new TypeError('Failed to fetch'));
    const { unmount } = render(<WallpaperDisplay asset={asset} />);

    await fail();
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
