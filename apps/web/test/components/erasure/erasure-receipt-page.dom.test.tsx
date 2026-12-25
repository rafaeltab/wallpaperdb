import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErasureReceiptPage } from '@/components/erasure/erasure-receipt-page';
import { componentTests } from '../../helpers/tags';

const token = `${'T0k_-'.repeat(8)}end`;
const fetcher = vi.fn<typeof fetch>();
const receipt = (status: string, done: boolean, copiesExpireAt: string | null = null) =>
  Response.json({
    status,
    stages: {
      profile: { state: 'deleted' },
      wallpapers: done
        ? { state: 'deleted', deletedCount: 2 }
        : { state: 'in-progress', deletedCount: null },
      assets: { state: done ? 'withdrawn' : 'in-progress' },
      searchIndex: { state: 'requested' },
      clerk: { state: done ? 'deleted' : 'in-progress' },
    },
    copiesExpireAt,
  });
const unavailable = () =>
  Response.json(
    { type: 'https://example.test/docs/problems/erasure-receipt-unavailable.md' },
    { status: 404 }
  );

function renderReceipt(receiptToken = token) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ErasureReceiptPage receiptToken={receiptToken} />
    </QueryClientProvider>
  );
}
const step = (name: string) =>
  within(screen.getByRole('list', { name: 'Progress' }))
    .getByText(name)
    .closest('li');

describe('Erasure receipt page', componentTests, () => {
  beforeEach(() => {
    fetcher.mockReset();
    vi.stubGlobal('fetch', fetcher);
    vi.stubEnv('VITE_BASE_PATH', '/web');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('shows the stages, the unknown expiry of copies and the link to keep', async () => {
    fetcher.mockImplementation(async () => receipt('in-progress', false));
    renderReceipt();
    expect(await screen.findByRole('heading', { name: 'Deletion in progress' })).toBeVisible();
    expect(step('Profile')).toHaveTextContent('Deleted');
    expect(step('Wallpapers')).toHaveTextContent('In progress');
    expect(step('Search')).toHaveTextContent('Removal requested');
    expect(screen.getByText(/isn't known yet/)).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Keep this link' })).toHaveValue(
      `${window.location.origin}/web/erasure-status/${token}`
    );
  });

  it('updates by itself until the erasure completes, then stops asking', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetcher.mockImplementationOnce(async () => receipt('in-progress', true));
    fetcher.mockImplementation(async () => receipt('completed', true, '2027-01-05T23:30:00.000Z'));
    renderReceipt();
    expect(await screen.findByText(/final confirmation is still pending/)).toBeInTheDocument();
    expect(screen.queryByText('Deletion completed')).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByRole('heading', { name: 'Deletion completed' })).toBeVisible();
    expect(screen.getByText(/expire by 5 January 2027/)).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    act(() => void window.dispatchEvent(new Event('visibilitychange')));
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('keeps the last progress through a temporary failure and recovers from it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetcher.mockImplementationOnce(async () => receipt('in-progress', false));
    fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    fetcher.mockImplementation(async () => receipt('completed', true));
    renderReceipt();
    await screen.findByRole('heading', { name: 'Deletion in progress' });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(await screen.findByText("We can't check the progress right now")).toBeInTheDocument();
    expect(step('Profile')).toHaveTextContent('Deleted');
    expect(screen.queryByText("This receipt isn't available")).not.toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(await screen.findByRole('heading', { name: 'Deletion completed' })).toBeVisible();
    expect(screen.queryByText("We can't check the progress right now")).not.toBeInTheDocument();
  });

  it('checks again at once when asked after a failure', async () => {
    fetcher.mockResolvedValueOnce(new Response('', { status: 502 }));
    fetcher.mockImplementation(async () => receipt('completed', true));
    renderReceipt();
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Deletion completed' })).toBeVisible();
  });

  it('gives an unavailable receipt no reason and no link to keep', async () => {
    fetcher.mockImplementation(async () => unavailable());
    renderReceipt();
    expect(
      await screen.findByRole('heading', { name: "This receipt isn't available" })
    ).toBeVisible();
    expect(screen.getByText(/We can't tell which/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it.each(['', 'short', `${token}/extra`, `${token} `])(
    'shows the same page for a malformed link without asking User (%j)',
    async (malformed) => {
      renderReceipt(malformed);
      expect(screen.getByRole('heading', { name: "This receipt isn't available" })).toBeVisible();
      expect(screen.getByText(/We can't tell which/)).toBeInTheDocument();
      expect(fetcher).not.toHaveBeenCalled();
    }
  );

  it('copies the link', async () => {
    fetcher.mockImplementation(async () => receipt('completed', true));
    renderReceipt();
    const user = userEvent.setup();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValueOnce();
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/Link copied/)).toBeInTheDocument();
    expect(write).toHaveBeenCalledWith(`${window.location.origin}/web/erasure-status/${token}`);
  });

  it('says that the link could not be copied', async () => {
    fetcher.mockImplementation(async () => receipt('completed', true));
    renderReceipt();
    const user = userEvent.setup();
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('insecure origin'));
    await user.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/couldn't be copied/)).toBeInTheDocument();
  });
});
