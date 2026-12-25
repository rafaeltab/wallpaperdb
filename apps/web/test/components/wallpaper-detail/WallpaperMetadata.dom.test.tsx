import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WallpaperMetadata } from '@/components/wallpaper-detail/WallpaperMetadata';
import type { Wallpaper } from '@/lib/graphql/types';
import { componentTests } from '../../helpers/tags';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params }: { children: React.ReactNode; params: { handle: string } }) => (
    <a href={`/profiles/@${params.handle}`}>{children}</a>
  ),
}));

const wallpaper: Wallpaper = {
  wallpaperId: 'wlpr_contributor',
  profileId: 'user_contributor',
  profile: {
    id: 'user_contributor',
    displayName: 'Ada Lovelace',
    handle: 'ada-lovelace',
    biographyMarkdown: '',
    picture: { id: 'asset_ada' },
    canonicalPath: '/profiles/@ada-lovelace',
  },
  asset: {
    id: 'asset_a',
    url: 'https://asset.example/assets/asset_a',
    capabilities: [
      {
        kind: 'ORIGINAL_ONLY',
        motion: null,
        depth: null,
        alpha: null,
        format: 'PNG',
        range: null,
        gamut: null,
        coverage: [{ width: 1920, height: 1080, limits: null }],
      },
    ],
  },
  uploadedAt: '2026-03-01T00:00:00.000Z',
  updatedAt: '2026-03-01T00:00:00.000Z',
};

const facts = {
  readiness: 'ready',
  width: 1920,
  height: 1080,
  format: 'png',
  motion: 'static',
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
};
const metadata = vi.fn<typeof fetch>();
const problem = (status: number, name: string, headers = {}) =>
  new Response(
    JSON.stringify({
      type: `https://github.com/rafaeltab/wallpaperdb/blob/main/docs/problems/${name}.md`,
    }),
    { status, headers: { 'Content-Type': 'application/problem+json', ...headers } }
  );
beforeEach(() => {
  metadata.mockReset().mockImplementation(async () => Response.json(facts));
  vi.stubGlobal('fetch', metadata);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function show(shown: Wallpaper, client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <WallpaperMetadata wallpaper={shown} />
    </QueryClientProvider>
  );
}
const fact = (label: string) => screen.queryByText(label)?.nextElementSibling?.textContent;

describe('WallpaperMetadata contributor', componentTests, () => {
  it('links a resolved contributor Profile with its picture and public identity', () => {
    show(wallpaper);

    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      '/asset/assets/asset_ada?w=48&h=48&format=webp&range=sdr&gamut=srgb'
    );
    expect(screen.getByText('Ada Lovelace')).toBeInTheDocument();
    expect(screen.getByText('@ada-lovelace')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ada Lovelace/ })).toHaveAttribute(
      'href',
      '/profiles/@ada-lovelace'
    );
    expect(screen.queryByText('User ID')).not.toBeInTheDocument();
  });

  it('shows an unlinked Unknown Profile fallback when the projection is missing', () => {
    show({ ...wallpaper, profileId: 'user_legacy', profile: null });

    expect(
      screen.getByRole('img', { name: "Unknown Profile's profile picture" })
    ).toBeInTheDocument();
    expect(screen.getByText('Unknown Profile')).toBeInTheDocument();
    expect(screen.getByText('user_legacy')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByText('User ID')).not.toBeInTheDocument();
  });
});

describe('WallpaperMetadata original', componentTests, () => {
  it('shows what Asset knows about the original', async () => {
    show(wallpaper);

    await waitFor(() => expect(fact('Format')).toBe('PNG'));
    expect(metadata.mock.calls[0][0]).toBe('/asset/assets/asset_a/metadata');
    expect(fact('Size')).toBe('1920×1080');
    expect(fact('Aspect ratio')).toBe('16:9');
    expect(fact('Dynamic range')).toBe('SDR');
    expect(fact('Colors')).toBe('sRGB');
    expect(fact('Color depth')).toBe('8-bit');
    expect(fact('Transparency')).toBe('None');
    expect(screen.queryByText('Unknown')).not.toBeInTheDocument();
  });

  it('shows unknown facts as unknown', async () => {
    metadata.mockImplementation(async () =>
      Response.json({ ...facts, readiness: 'original-only', gamut: null, depth: null })
    );
    show(wallpaper);

    await waitFor(() => expect(fact('Colors')).toBe('Unknown'));
    expect(fact('Color depth')).toBe('Unknown');
    expect(fact('Dynamic range')).toBe('SDR');
    expect(screen.getByText(/this original can't be converted/)).toBeInTheDocument();
  });

  it.each([
    [422, 'source-uninspectable', "The original can't be read"],
    [500, 'inspection-failed', 'Checking the original failed'],
    [404, 'asset-not-found', 'The original is no longer available'],
  ])('explains %s %s without a retry or made-up facts', async (status, name, explanation) => {
    metadata.mockImplementation(async () => problem(status, name));
    show(wallpaper);

    expect(await screen.findByText(new RegExp(explanation))).toBeInTheDocument();
    expect(fact('Size')).toBe('1920×1080');
    expect(fact('Format')).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Try details again' })).not.toBeInTheDocument();
    expect(metadata).toHaveBeenCalledOnce();
  });

  it('does not guess which Source is the original', async () => {
    metadata.mockImplementation(async () => problem(422, 'source-uninspectable'));
    if (!wallpaper.asset) throw new Error('Expected an Asset');
    const [capability] = wallpaper.asset.capabilities;
    const coverage = [...capability.coverage, { width: 3840, height: 1600, limits: null }];
    show({
      ...wallpaper,
      asset: { ...wallpaper.asset, capabilities: [{ ...capability, coverage }] },
    });

    expect(await screen.findByText(/can't be read/)).toBeInTheDocument();
    expect(fact('Size')).toBe('Unknown');
    expect(fact('Aspect ratio')).toBe('Unknown');
  });

  it('keeps its message and button while it asks again', async () => {
    metadata.mockImplementation(async () =>
      problem(503, 'metadata-pending', { 'Retry-After': '30' })
    );
    show(wallpaper);

    const retry = await screen.findByRole('button', { name: 'Try details again' });
    expect(retry).toBeEnabled();
    let respond: (response: Response) => void = () => {};
    metadata.mockImplementation(() => new Promise((resolve) => (respond = resolve)));
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    expect(screen.getByText(/still being checked/)).toBeInTheDocument();
    await act(async () => respond(Response.json(facts)));
    await waitFor(() => expect(fact('Format')).toBe('PNG'));
    expect(retry).not.toBeInTheDocument();
  });

  it('keeps known facts when the panel opens again during an outage', async () => {
    vi.useFakeTimers();
    const client = new QueryClient({ defaultOptions: { queries: { gcTime: 60 * 60 * 1000 } } });
    const panel = show(wallpaper, client);
    await act(async () => vi.advanceTimersByTimeAsync(6 * 60 * 1000));
    metadata.mockImplementation(async () => problem(503, 'processing-unavailable'));
    panel.unmount();
    show(wallpaper, client);

    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(fact('Format')).toBe('PNG');
    expect(screen.queryByText(/temporarily unavailable/)).not.toBeInTheDocument();
  });

  it('treats facts that break off on the way as temporarily unavailable', async () => {
    metadata.mockImplementationOnce(async () => new Response('{"width": 19'));
    show(wallpaper);

    expect(await screen.findByText(/temporarily unavailable/)).toBeInTheDocument();
    await waitFor(() => expect(fact('Format')).toBe('PNG'), { timeout: 3000 });
  });

  it.each([
    [503, 'metadata-pending', 'still being checked'],
    [503, 'processing-unavailable', 'temporarily unavailable'],
  ])('retries %s %s by itself and then on request', async (status, name, explanation) => {
    vi.useFakeTimers();
    metadata.mockImplementation(async () => problem(status, name));
    show(wallpaper);

    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText(new RegExp(explanation))).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(metadata).toHaveBeenCalledTimes(4);

    metadata.mockImplementation(async () => Response.json(facts));
    fireEvent.click(screen.getByRole('button', { name: 'Try details again' }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(fact('Format')).toBe('PNG');
    expect(screen.queryByText(new RegExp(explanation))).not.toBeInTheDocument();
  });
});
