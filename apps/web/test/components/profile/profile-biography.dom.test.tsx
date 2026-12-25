import { GatewayAdmissionError } from '@/features/request-admission/adapters/graphql';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateProfileMarkdown } from '@wallpaperdb/profile-markdown';
import { BiographyMarkdown, ProfileBiography } from '@/components/profile/profile-biography';
import { profileQueryKey } from '@/components/profile-bootstrap';
import { request } from '@/lib/graphql/client';
import type { Wallpaper, WallpaperAsset } from '@/lib/graphql/types';
import { componentTests } from '../../helpers/tags';

vi.mock('@/lib/graphql/client', () => ({ request: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, params }: { children: React.ReactNode; params: { wallpaperId: string } }) => (
    <a href={`/wallpapers/${params.wallpaperId}`}>{children}</a>
  ),
}));

const profileId = 'user_123';
const assetUrl = '/asset/assets/asset_own';
const asset: WallpaperAsset & { id: string } = {
  id: 'asset_own',
  url: assetUrl,
  capabilities: [
    {
      kind: 'QUALIFIED',
      format: 'WEBP',
      range: 'SDR',
      gamut: 'SRGB',
      coverage: [{ width: 800, height: 600 }],
    },
  ],
};
const rendition = `${assetUrl}?w=480&h=360&fit=inside&format=webp&range=sdr&gamut=srgb&motion=static&transparency=coerce`;

describe('Biography Markdown', componentTests, () => {
  beforeEach(() => vi.mocked(request).mockReset());
  afterEach(() => vi.useRealTimers());

  it('keeps public retry budgets across unchanged owner polling and refreshes for a new Profile version', async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValue({ getWallpaper: null });
    const client = new QueryClient();
    const profile = {
      id: profileId,
      version: 7,
      biographyMarkdown: '![Forest](wallpaper:wlpr_own)',
      pictureImportStatus: 'retrying',
    };
    client.setQueryData(profileQueryKey(profileId), profile);
    render(
      <QueryClientProvider client={client}>
        <ProfileBiography profile={profile} />
      </QueryClientProvider>
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const delay of [1000, 2000, 4000])
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    expect(request).toHaveBeenCalledTimes(4);
    for (let count = 1; count <= 3; count += 1) {
      await act(() =>
        client.setQueryData(profileQueryKey(profileId), profile, { updatedAt: Date.now() + count })
      );
      await act(async () => vi.advanceTimersByTimeAsync(10000));
    }
    expect(request).toHaveBeenCalledTimes(4);
    vi.mocked(request).mockResolvedValue({
      getWallpaper: {
        wallpaperId: 'wlpr_own',
        profileId,
        uploadedAt: '',
        updatedAt: '',
        asset,
      },
    });
    await act(() => client.setQueryData(profileQueryKey(profileId), { ...profile, version: 8 }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole('img', { name: 'Forest' })).toHaveAttribute('src', rendition);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('keeps an external-link warning open across unrelated parent renders', async () => {
    const user = userEvent.setup();
    const biography = () => (
      <BiographyMarkdown profileId={profileId} markdown="[My website](https://example.com)" />
    );
    const { rerender } = render(biography());
    await user.click(screen.getByRole('button', { name: /my website.*example.com/i }));
    expect(screen.getByRole('alertdialog', { name: 'Leave WallpaperDB?' })).toBeInTheDocument();
    rerender(biography());
    const dialog = screen.getByRole('alertdialog', { name: 'Leave WallpaperDB?' });
    expect(within(dialog).getByRole('link', { name: 'Continue to example.com' })).toHaveAttribute(
      'href',
      'https://example.com/'
    );
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /my website.*example.com/i })).toHaveFocus();
  });

  it('preserves an exhausted or ready embed across unrelated parent renders', async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValue({ getWallpaper: null });
    const client = new QueryClient();
    const biography = () => (
      <QueryClientProvider client={client}>
        <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
      </QueryClientProvider>
    );
    const { rerender } = render(biography());
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const delay of [1000, 2000, 4000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(request).toHaveBeenCalledTimes(4);
    for (let count = 0; count < 3; count += 1) {
      rerender(biography());
      await act(async () => vi.advanceTimersByTimeAsync(10000));
    }
    expect(request).toHaveBeenCalledTimes(4);
    vi.mocked(request).mockResolvedValue({
      getWallpaper: {
        wallpaperId: 'wlpr_own',
        profileId,
        uploadedAt: '',
        updatedAt: '',
        asset,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Try wallpaper again' }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole('img', { name: 'Forest' })).toBeInTheDocument();
    for (let count = 0; count < 3; count += 1) {
      rerender(biography());
      await act(async () => vi.advanceTimersByTimeAsync(10000));
    }
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('starts a fresh retry budget when an exhausted embed changes wallpaper and Profile identity', async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValue({ getWallpaper: null });
    const client = new QueryClient();
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
      </QueryClientProvider>
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const delay of [1000, 2000, 4000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(request).toHaveBeenCalledTimes(4);
    rerender(
      <QueryClientProvider client={client}>
        <BiographyMarkdown profileId="user_other" markdown="![Ocean](wallpaper:wlpr_other)" />
      </QueryClientProvider>
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(request).toHaveBeenCalledTimes(5);
    for (const delay of [1000, 2000, 4000, 60000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    }
    expect(request).toHaveBeenCalledTimes(8);
    expect(request).toHaveBeenLastCalledWith(expect.any(String), { wallpaperId: 'wlpr_other' });
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
  });

  it('bounds missing-embed retries and lets a public visitor explicitly try again', async () => {
    vi.useFakeTimers();
    vi.mocked(request).mockResolvedValue({ getWallpaper: null });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
      </QueryClientProvider>
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    for (const delay of [1000, 2000, 4000, 60000])
      await act(async () => vi.advanceTimersByTimeAsync(delay));
    expect(request).toHaveBeenCalledTimes(4);
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    const wallpaper: Wallpaper = {
      wallpaperId: 'wlpr_own',
      profileId,
      uploadedAt: '',
      updatedAt: '',
      asset,
    };
    vi.mocked(request).mockResolvedValue({ getWallpaper: wallpaper });
    fireEvent.click(screen.getByRole('button', { name: 'Try wallpaper again' }));
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByRole('img', { name: 'Forest' })).toHaveAttribute('src', rendition);
    expect(request).toHaveBeenCalledTimes(5);
  });

  it('retries missing and unrenderable own wallpapers until its Asset arrives', async () => {
    vi.useFakeTimers();
    const wallpaper: Wallpaper = {
      wallpaperId: 'wlpr_own',
      profileId,
      uploadedAt: '',
      updatedAt: '',
      asset,
    };
    vi.mocked(request)
      .mockResolvedValueOnce({ getWallpaper: null })
      .mockResolvedValueOnce({ getWallpaper: { ...wallpaper, asset: null } })
      .mockResolvedValue({ getWallpaper: wallpaper });
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
      </QueryClientProvider>
    );
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText('Wallpaper unavailable.')).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(screen.queryByRole('img')).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(screen.getByRole('img', { name: 'Forest' })).toHaveAttribute('src', rendition);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('supports configured long Biographies and limits only an explicitly bounded preview', () => {
    const text = 'a'.repeat(5500);
    const markdown = `**${text}**`;
    const { rerender } = render(
      <BiographyMarkdown profileId={profileId} markdown={markdown} maxCharacters={6000} />
    );
    expect(screen.getByText(text).tagName).toBe('STRONG');
    rerender(<BiographyMarkdown profileId={profileId} markdown={markdown} maxCharacters={5000} />);
    expect(screen.getByText('This Biography cannot be displayed safely.')).toBeInTheDocument();
    rerender(<BiographyMarkdown profileId={profileId} markdown={markdown} />);
    expect(screen.getByText(text).tagName).toBe('STRONG');
  });

  it.each(['missing', 'foreign', 'mismatched'] as const)(
    'withholds an embed when public Wallpaper data is %s',
    async (state) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const wallpaper: Wallpaper = {
        wallpaperId: state === 'mismatched' ? 'different_wallpaper' : 'wlpr_own',
        profileId: state === 'foreign' ? 'another_user' : profileId,
        uploadedAt: '',
        updatedAt: '',
        asset,
      };
      vi.mocked(request).mockResolvedValueOnce({
        getWallpaper: state === 'missing' ? null : wallpaper,
      });
      render(
        <QueryClientProvider client={client}>
          <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
        </QueryClientProvider>
      );
      expect(await screen.findByText('Wallpaper unavailable.')).toBeInTheDocument();
      expect(screen.queryByRole('img')).not.toBeInTheDocument();
    }
  );

  it('renders a published own-Wallpaper shorthand through the shared plugin and verified Wallpaper data', async () => {
    const wallpaper: Wallpaper = {
      wallpaperId: 'wlpr_own',
      profileId,
      uploadedAt: '',
      updatedAt: '',
      asset,
    };
    vi.mocked(request).mockResolvedValueOnce({ getWallpaper: wallpaper });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={client}>
        <BiographyMarkdown
          profileId={profileId}
          markdown="My favorite: ![Forest at dawn](wallpaper:wlpr_own)"
        />
      </QueryClientProvider>
    );
    const picture = await screen.findByRole('img', { name: 'Forest at dawn' });
    expect(picture).toHaveAttribute('src', rendition);
    expect(picture.closest('a')).toHaveAttribute('href', '/wallpapers/wlpr_own');
    expect(container.querySelector('p div, p figure')).toBeNull();
    expect(request).toHaveBeenCalledWith(expect.any(String), { wallpaperId: 'wlpr_own' });
  });

  it('offers a retry beside the link when an embedded image is temporarily unavailable', async () => {
    vi.mocked(request).mockResolvedValueOnce({
      getWallpaper: { wallpaperId: 'wlpr_own', profileId, uploadedAt: '', updatedAt: '', asset },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 503 }))
    );
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
      </QueryClientProvider>
    );
    try {
      const failed = await screen.findByRole('img', { name: 'Forest' });
      fireEvent.error(failed);
      const retry = await screen.findByRole('button', { name: 'Try image again' });
      expect(retry.closest('a')).toBeNull();
      expect(container.querySelector('p div, p p')).toBeNull();
      expect(screen.getByRole('link', { name: 'View wallpaper' })).toBeInTheDocument();
      fireEvent.click(retry);
      const image = screen.getByAltText('Forest');
      expect(image).not.toBe(failed);
      fireEvent.load(image);
      expect(screen.getByRole('img', { name: 'Forest' })).toBeVisible();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the normalized external destination and requires a keyboard-accessible warning before navigation', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <BiographyMarkdown
        profileId={profileId}
        markdown="[My website](https://EXAMPLE.com:443/path?q=one#about)"
      />
    );
    expect(container.querySelector('a[href^="https:"]')).toBeNull();
    const trigger = screen.getByRole('button', { name: /my website.*example.com/i });
    await user.tab();
    expect(trigger).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('alertdialog', { name: 'Leave WallpaperDB?' });
    expect(dialog).toHaveTextContent('https://example.com/path?q=one#about');
    expect(dialog).toHaveTextContent('example.com');
    const continueLink = within(dialog).getByRole('link', { name: 'Continue to example.com' });
    expect(continueLink).toHaveAttribute('href', 'https://example.com/path?q=one#about');
    expect(continueLink).toHaveAttribute('rel', 'nofollow ugc noopener noreferrer');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(container.querySelector('a[href^="https:"]')).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it('fails closed for malicious Markdown that the shared authoring policy rejects', () => {
    const { rerender, container } = render(<BiographyMarkdown profileId={profileId} markdown="" />);
    for (const markdown of [
      '<img src=x onerror=alert(1)>',
      '[click](javascript:alert(1))',
      '[click](https://user:password@example.com)',
      '![photo](https://images.example/picture.png)',
      '![photo](data:image/png;base64,AAAA)',
      '[download](ftp://files.example/a)',
      '[![Forest](wallpaper:wlpr_own)](https://example.com)',
    ]) {
      expect(validateProfileMarkdown(markdown).valid).toBe(false);
      rerender(<BiographyMarkdown profileId={profileId} markdown={markdown} />);
      expect(screen.getByText('This Biography cannot be displayed safely.')).toBeInTheDocument();
      expect(container.querySelector('img, a, iframe, script')).toBeNull();
    }
  });

  it('renders the allowed Markdown and GFM subset into semantic React elements', () => {
    render(
      <BiographyMarkdown
        profileId={profileId}
        markdown={
          '# About me\n\n**Wallpaper collector** and ~~retired gamer~~.\n\n- Nature\n- Space\n\n> Made with care\n\n```text\nconst greeting = "hello";\n```\n\n| Genre | Count |\n| --- | --- |\n| Nature | 12 |'
        }
      />
    );
    expect(screen.getByRole('heading', { name: 'About me' })).toBeInTheDocument();
    expect(screen.getByText('Wallpaper collector').tagName).toBe('STRONG');
    expect(screen.getByText('retired gamer').tagName).toBe('DEL');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect(screen.getByText('Made with care').closest('blockquote')).not.toBeNull();
    expect(screen.getByText('const greeting = "hello";').closest('pre')).not.toBeNull();
    expect(within(screen.getByRole('table')).getByRole('cell', { name: '12' })).toBeInTheDocument();
  });
});

describe('Biography wallpaper admission errors', componentTests, () => {
  afterEach(() => vi.useRealTimers());
  it.each([429, 503] as const)(
    'explains HTTP %s and does not run missing-wallpaper retries after denial',
    async (status) => {
      vi.useFakeTimers();
      vi.mocked(request).mockReset().mockRejectedValue(new GatewayAdmissionError(status, 2000));
      const client = new QueryClient();
      const view = render(
        <QueryClientProvider client={client}>
          <BiographyMarkdown profileId={profileId} markdown="![Forest](wallpaper:wlpr_own)" />
        </QueryClientProvider>
      );
      try {
        await act(async () => vi.advanceTimersByTimeAsync(10));
        expect(screen.getByRole('alert')).toHaveTextContent(status === 429 ? 'network' : 'busy');
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        expect(request).toHaveBeenCalledTimes(status === 429 ? 2 : 1);
        expect(screen.getByRole('button', { name: 'Try wallpaper again' })).toBeEnabled();
        expect(view.container.querySelector('p div, p p')).toBeNull();
      } finally {
        view.unmount();
        client.clear();
      }
    }
  );
});
