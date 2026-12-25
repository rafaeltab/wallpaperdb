import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { profileQueryKey } from '@/components/profile-bootstrap';
import type { Profile } from '@/lib/api/user';
import { GET_PROFILE, GET_PROFILE_BY_HANDLE, GET_WALLPAPER } from '@/lib/graphql/queries';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfilePicture } from '@/components/profile/profile-picture';
import { componentTests } from '../../helpers/tags';

const profile = {
  id: 'user_123',
  displayName: 'Ada Lovelace',
  picture: { id: 'asset_1' },
};
const pictureUrl = '/asset/assets/asset_1?w=88&h=88&format=webp&range=sdr&gamut=srgb';

describe('ProfilePicture', componentTests, () => {
  const originalDecode = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
  beforeEach(() => {
    // jsdom does not decode images. Individual tests control deferred browser decoding.
    Object.defineProperty(HTMLImageElement.prototype, 'decode', {
      configurable: true,
      writable: true,
      value: vi.fn().mockResolvedValue(undefined),
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    if (originalDecode) Object.defineProperty(HTMLImageElement.prototype, 'decode', originalDecode);
    else Reflect.deleteProperty(HTMLImageElement.prototype, 'decode');
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('shows a muted loading status without initials until the picture is ready', async () => {
    render(<ProfilePicture profile={profile} />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
    expect(screen.getByRole('img')).not.toHaveTextContent('AL');
    const image = screen.getByAltText("Ada Lovelace's profile picture");
    expect(image).toHaveAttribute('aria-hidden', 'true');
    await act(async () => fireEvent.load(image));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
  });

  it('keeps the saved picture hidden until decoding finishes after load', async () => {
    render(<ProfilePicture profile={profile} />);
    const image = screen.getByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
    let finishDecoding = () => {};
    image.decode = () =>
      new Promise<void>((resolve) => {
        finishDecoding = resolve;
      });
    fireEvent.load(image);
    expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
    expect(image).toHaveClass('opacity-0');
    expect(screen.getByRole('img')).not.toHaveTextContent('AL');
    await act(async () => finishDecoding());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(image).not.toHaveClass('opacity-0');
  });

  it('keeps the placeholder through bounded retries when decoding rejects', async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLImageElement.prototype, 'decode').mockRejectedValue(
      new DOMException('Invalid image', 'EncodingError')
    );
    render(<ProfilePicture profile={profile} />);
    await act(async () => fireEvent.load(screen.getByAltText("Ada Lovelace's profile picture")));
    for (const delay of [1000, 2000, 4000]) {
      expect(screen.getByRole('status')).toBeInTheDocument();
      expect(screen.getByRole('img')).not.toHaveTextContent('AL');
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      await act(async () => fireEvent.load(screen.getByAltText("Ada Lovelace's profile picture")));
    }
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
  });

  it.each(['resolve', 'reject'])(
    'bounds stalled decoding and ignores its late %s after recovery',
    async (outcome) => {
      vi.useFakeTimers();
      render(<ProfilePicture profile={profile} />);
      const image = screen.getByAltText<HTMLImageElement>("Ada Lovelace's profile picture");
      let finishDecoding = () => {};
      let failDecoding = (_reason: Error) => {};
      image.decode = () =>
        new Promise<void>((resolve, reject) => {
          finishDecoding = resolve;
          failDecoding = reject;
        });
      fireEvent.load(image);
      await act(async () => vi.advanceTimersByTimeAsync(15000));
      expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
      fireEvent.focus(window);
      const recovered = screen.getByAltText("Ada Lovelace's profile picture");
      await act(async () => {
        if (outcome === 'resolve') finishDecoding();
        else failDecoding(new Error('Stale decode failed'));
      });
      expect(screen.getByRole('status')).toBeInTheDocument();
      expect(recovered).toHaveClass('opacity-0');
      await act(async () => fireEvent.load(recovered));
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(recovered).not.toHaveClass('opacity-0');
    }
  );

  it('recovers a signed-out same-version picture when the window regains focus after an outage', async () => {
    vi.useFakeTimers();
    render(<ProfilePicture profile={profile} />);
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    for (const delay of [1000, 2000, 4000]) {
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    }
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(screen.queryByAltText("Ada Lovelace's profile picture")).not.toBeInTheDocument();
    fireEvent(window, new Event('focus'));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
  });

  it('retries an exhausted same-asset picture after an owner refresh or public projection convergence', async () => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_ASSET_URL', '/asset');
    const client = new QueryClient();
    const owner: Profile = {
      pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
      ...profile,
      handle: 'ada',
      biographyMarkdown: '',
      pictureAssetId: profile.picture.id,
      version: 2,
      createdAt: '',
      updatedAt: '',
    };
    client.setQueryData(profileQueryKey(profile.id), owner);
    const view = (version: number) => (
      <QueryClientProvider client={client}>
        <ProfilePicture profile={{ ...profile, version }} />
      </QueryClientProvider>
    );
    const rendered = render(view(1));
    async function exhaust() {
      fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
      for (const delay of [1000, 2000, 4000]) {
        await act(async () => vi.advanceTimersByTimeAsync(delay));
        fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
      }
      expect(screen.queryByAltText("Ada Lovelace's profile picture")).not.toBeInTheDocument();
    }
    await exhaust();
    await act(async () => {
      await client.fetchQuery({
        queryKey: profileQueryKey(profile.id),
        queryFn: async () => owner,
        staleTime: 0,
      });
    });
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
    await exhaust();
    rendered.rerender(view(2));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
  });

  it('adopts matching owner pictures and removals immediately while allowing newer public versions to win', async () => {
    vi.stubEnv('VITE_ASSET_URL', '/asset');
    const client = new QueryClient();
    const owner: Profile = {
      pictureUploadLimits: { maxBytes: 5242880, maxPixels: 20000000, maxDecodedBytes: 80000000 },
      ...profile,
      handle: 'ada',
      biographyMarkdown: '',
      pictureAssetId: 'owner_picture',
      version: 2,
      createdAt: '',
      updatedAt: '',
    };
    client.setQueryData(profileQueryKey(profile.id), owner);
    const view = (version: number, id = profile.id) => (
      <QueryClientProvider client={client}>
        <ProfilePicture profile={{ ...profile, id, version }} />
      </QueryClientProvider>
    );
    const rendered = render(view(1));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      '/asset/assets/owner_picture?w=88&h=88&format=webp&range=sdr&gamut=srgb'
    );
    await act(() =>
      client.setQueryData(profileQueryKey(profile.id), {
        ...owner,
        version: 3,
        pictureAssetId: null,
      })
    );
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    rendered.rerender(view(4));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
    rendered.rerender(view(1, 'another_user'));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
    for (const query of [GET_PROFILE, GET_PROFILE_BY_HANDLE, GET_WALLPAPER])
      expect(query).toMatch(/\bversion\b/);
  });

  it('shows many pictures without a metadata request', () => {
    const fetched = vi.spyOn(globalThis, 'fetch');
    render(
      Array.from({ length: 30 }, (_, index) => `user_${index}`).map((user) => (
        <ProfilePicture
          key={user}
          profile={{ ...profile, id: user, picture: { id: 'asset_1' } }}
          slot="filter"
        />
      ))
    );
    expect(screen.getAllByAltText("Ada Lovelace's profile picture")).toHaveLength(30);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('retries a failed Asset picture at the same sizes, then explains the generated avatar', async () => {
    vi.useFakeTimers();
    render(<ProfilePicture profile={{ ...profile, picture: { id: 'asset_1' } }} slot="menu" />);
    const srcSet = screen.getByAltText("Ada Lovelace's profile picture").getAttribute('srcset');
    expect(srcSet).toContain('/asset/assets/asset_1?w=24&h=24');
    for (const delay of [1000, 2000, 4000]) {
      fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
      expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
      await act(async () => vi.advanceTimersByTimeAsync(delay));
      expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
        'srcset',
        srcSet
      );
    }
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
  });

  it('keeps loading between bounded retries and explains the terminal fallback until the asset changes', async () => {
    vi.useFakeTimers();
    const rendered = render(<ProfilePicture profile={profile} />);
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    const fallback = screen.getByRole('img', { name: "Ada Lovelace's profile picture" });
    expect(fallback).not.toHaveTextContent('AL');
    expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');

    for (const delay of [1000, 2000, 4000]) {
      await act(async () => vi.advanceTimersByTime(delay));
      const retry = screen.getByAltText("Ada Lovelace's profile picture");
      expect(retry).toHaveAttribute('src', pictureUrl);
      fireEvent.error(retry);
      if (delay < 4000) {
        expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
        expect(screen.getByRole('img')).not.toHaveTextContent('AL');
      }
    }
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
    await act(async () => vi.advanceTimersByTime(60000));
    expect(screen.queryByAltText("Ada Lovelace's profile picture")).not.toBeInTheDocument();

    rendered.rerender(
      <ProfilePicture
        profile={{
          ...profile,
          picture: { id: 'asset_2' },
        }}
      />
    );
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      '/asset/assets/asset_2?w=88&h=88&format=webp&range=sdr&gamut=srgb'
    );
    fireEvent.load(screen.getByAltText("Ada Lovelace's profile picture"));
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      '/asset/assets/asset_2?w=88&h=88&format=webp&range=sdr&gamut=srgb'
    );
  });

  it.each(['focus', 'online', 'visibilitychange'])(
    'bounds stalled loads and gives %s recovery a fresh loading budget',
    async (event) => {
      vi.useFakeTimers();
      render(<ProfilePicture profile={profile} />);
      await act(async () => vi.advanceTimersByTimeAsync(14999));
      expect(screen.getByRole('status')).toBeInTheDocument();
      await act(async () => vi.advanceTimersByTimeAsync(1));
      expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
      const target = event === 'visibilitychange' ? document : window;
      fireEvent(target, new Event(event));
      expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
      await act(async () => vi.advanceTimersByTimeAsync(14999));
      expect(screen.getByRole('status')).toBeInTheDocument();
      await act(async () => fireEvent.load(screen.getByAltText("Ada Lovelace's profile picture")));
      await act(async () => vi.advanceTimersByTimeAsync(60000));
      expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
        'src',
        pictureUrl
      );
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    }
  );

  it('counts retry waits in the overall loading budget and ignores a late success', async () => {
    vi.useFakeTimers();
    render(<ProfilePicture profile={profile} />);
    await act(async () => vi.advanceTimersByTimeAsync(13000));
    fireEvent.error(screen.getByAltText("Ada Lovelace's profile picture"));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const retry = screen.getByAltText("Ada Lovelace's profile picture");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    fireEvent.load(retry);
    expect(screen.getByRole('img')).toHaveAccessibleDescription('Profile picture unavailable');
  });

  it('shows a cached image after decoding when the browser reports it already complete', async () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(512);
    let finishDecoding = () => {};
    vi.spyOn(HTMLImageElement.prototype, 'decode').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDecoding = resolve;
        })
    );
    render(<ProfilePicture profile={profile} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
    await act(async () => finishDecoding());
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      pictureUrl
    );
  });

  it('abandons replaced pictures, Profiles, Reset, and unmounted loading lifetimes', async () => {
    vi.useFakeTimers();
    const view = render(<ProfilePicture profile={profile} />);
    const original = screen.getByAltText("Ada Lovelace's profile picture");
    let finishDecoding = () => {};
    Object.defineProperty(original, 'decode', {
      value: () =>
        new Promise<void>((resolve) => {
          finishDecoding = resolve;
        }),
    });
    fireEvent.load(original);
    await act(async () => vi.advanceTimersByTimeAsync(10000));
    const replacement = { ...profile, picture: { id: 'asset_new' } };
    view.rerender(<ProfilePicture profile={replacement} />);
    await act(async () => finishDecoding());
    fireEvent.load(original);
    fireEvent.error(original);
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByRole('status')).toBeInTheDocument();
    const previousProfile = screen.getByAltText("Ada Lovelace's profile picture");
    view.rerender(
      <ProfilePicture
        profile={{ ...replacement, id: 'another-profile', displayName: 'Grace Hopper' }}
      />
    );
    fireEvent.load(previousProfile);
    expect(screen.getByRole('status')).toBeInTheDocument();
    const pending = screen.getByAltText("Grace Hopper's profile picture");
    view.rerender(<ProfilePicture profile={{ ...profile, picture: null }} />);
    fireEvent.load(pending);
    fireEvent.error(pending);
    await act(async () => vi.advanceTimersByTimeAsync(60000));
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(screen.getByRole('img')).not.toHaveAccessibleDescription();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    view.rerender(<ProfilePicture profile={profile} />);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
