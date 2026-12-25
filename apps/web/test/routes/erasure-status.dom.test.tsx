import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { uiCompositionTests } from '../helpers/tags';

vi.mock('@clerk/react', () => {
  const clerk = () => {
    throw new Error('The receipt must not use Clerk');
  };
  return { ClerkProvider: clerk, useAuth: clerk, useClerk: clerk, useUser: clerk };
});

const token = 'q'.repeat(43);
const fetcher = vi.fn<typeof fetch>();

function openApp(path: string) {
  window.history.pushState({}, '', `/web${path}`);
  render(<App />);
}

describe('The erasure receipt address', uiCompositionTests, () => {
  beforeEach(() => {
    fetcher.mockReset();
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('VITE_BASE_PATH', '/web');
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('shows the progress in a document without Clerk or the application layout', async () => {
    fetcher.mockImplementation(async () =>
      Response.json({
        status: 'completed',
        stages: {
          profile: { state: 'deleted' },
          wallpapers: { state: 'deleted', deletedCount: 1 },
          assets: { state: 'withdrawn' },
          searchIndex: { state: 'requested' },
          clerk: { state: 'deleted' },
        },
        copiesExpireAt: null,
      })
    );
    openApp(`/erasure-status/${token}`);
    expect(await screen.findByRole('heading', { name: 'Deletion completed' })).toBeVisible();
    expect(screen.getByText(/^1 Wallpaper deleted\./)).toBeInTheDocument();
    expect(screen.queryByRole('banner')).not.toBeInTheDocument();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([`/user/erasure-status/${token}`]);
  });

  it.each(['/erasure-status', '/erasure-status/', '/erasure-status/a/b', '/erasure-status/%E0%A4'])(
    'opens the unavailable receipt for the damaged address %s',
    async (path) => {
      openApp(path);
      expect(
        await screen.findByRole('heading', { name: "This receipt isn't available" })
      ).toBeVisible();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );
});
