import { useAuth } from '@clerk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProfileSettingsPage } from '@/components/profile/profile-settings-page';
import { ProfileBootstrap } from '@/components/profile-bootstrap';
import { openReceipt } from '@/features/account-erasure/adapters/location';
import { componentTests } from '../../helpers/tags';

vi.mock('@clerk/react', () => ({ useAuth: vi.fn() }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a href="/sign-in">{children}</a>,
}));
vi.mock('@/lib/api/user', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/user')>();
  // An erased Profile can't be loaded, and the request must stay possible then.
  return { ...original, userApi: { ensureProfile: vi.fn().mockRejectedValue(new Error('gone')) } };
});
vi.mock('@/features/account-erasure/adapters/location', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/account-erasure/adapters/location')>()),
  openReceipt: vi.fn(),
}));

const receiptToken = 'r'.repeat(43);
const credential = (userId: string) => `header.${btoa(JSON.stringify({ sub: userId }))}.signature`;
const getToken = vi.fn<() => Promise<string | null>>();
const fetcher = vi.fn<typeof fetch>();
const accept = () => Response.json({ status: 'erasing', receiptToken }, { status: 202 });

function holdResponse() {
  let respond: (response: Response) => void = () => {};
  fetcher.mockReturnValue(
    new Promise((resolve) => {
      respond = resolve;
    })
  );
  return (response: Response) => respond(response);
}

function signIn(userId: string | null) {
  vi.mocked(useAuth, { partial: true }).mockReturnValue(
    userId
      ? { getToken, isLoaded: true, isSignedIn: true, userId }
      : { getToken, isLoaded: true, isSignedIn: false, userId: null }
  );
}

function renderSettings() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = () => (
    <QueryClientProvider client={client}>
      <ProfileSettingsPage />
    </QueryClientProvider>
  );
  let view = render(page());
  return {
    user: userEvent.setup(),
    update: () => view.rerender(page()),
    leave: () => view.unmount(),
    visitElsewhere: () => {
      view = render(
        <QueryClientProvider client={client}>
          <ProfileBootstrap />
        </QueryClientProvider>
      );
    },
    comeBack: () => {
      view = render(page());
    },
  };
}

async function openConfirmation(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Delete account' }));
  return within(screen.getByRole('alertdialog', { name: 'Delete your account?' }));
}

async function confirm(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await openConfirmation(user);
  await user.type(dialog.getByRole('textbox'), 'delete my account');
  await user.click(dialog.getByRole('button', { name: 'Delete my account' }));
  return dialog;
}

describe('Account deletion settings', componentTests, () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetcher);
    fetcher.mockReset();
    vi.mocked(openReceipt).mockReset();
    getToken.mockReset().mockResolvedValue(credential('user_ada'));
    signIn('user_ada');
  });

  it('says what is deleted and to keep the link before anything can be confirmed', async () => {
    const { user } = renderSettings();
    const dialog = await openConfirmation(user);
    expect(dialog.getByText(/can't be undone/)).toBeInTheDocument();
    expect(dialog.getByText(/every Wallpaper you contributed/)).toBeInTheDocument();
    expect(dialog.getByText('Keep the link you get next.')).toBeInTheDocument();
    expect(dialog.getByRole('button', { name: 'Delete my account' })).toBeDisabled();
    await user.type(dialog.getByRole('textbox'), 'delete{Enter}');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('sends nothing when the User cancels', async () => {
    const { user } = renderSettings();
    const dialog = await openConfirmation(user);
    await user.type(dialog.getByRole('textbox'), 'delete my account');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('opens the receipt once for a double confirmation and still shows its link', async () => {
    const respond = holdResponse();
    const { user } = renderSettings();
    const dialog = await openConfirmation(user);
    await user.type(dialog.getByRole('textbox'), 'delete my account{Enter}{Enter}');
    expect(dialog.getByRole('button', { name: 'Starting deletion…' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    respond(accept());
    expect(
      await screen.findByRole('link', { name: new RegExp(`/erasure-status/${receiptToken}$`) })
    ).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(vi.mocked(openReceipt).mock.calls).toEqual([[receiptToken]]);
  });

  it('opens the receipt when the session ends before the response arrives', async () => {
    const respond = holdResponse();
    const { user, update } = renderSettings();
    await confirm(user);
    signIn(null);
    update();
    respond(accept());
    await waitFor(() => expect(openReceipt).toHaveBeenCalledWith(receiptToken));
  });

  it('keeps one request while the User leaves the page and comes back', async () => {
    const respond = holdResponse();
    const { user, leave, comeBack } = renderSettings();
    await confirm(user);
    leave();
    comeBack();
    const dialog = await openConfirmation(user);
    expect(dialog.getByRole('button', { name: 'Starting deletion…' })).toBeDisabled();
    respond(accept());
    await waitFor(() => expect(openReceipt).toHaveBeenCalledOnce());
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(['user_ada', null])(
    'still offers the retry after leaving during a request that fails (%s)',
    async (returning) => {
      const respond = holdResponse();
      const { user, leave, comeBack } = renderSettings();
      await confirm(user);
      leave();
      signIn(returning);
      if (!returning) getToken.mockResolvedValue(null);
      comeBack();
      respond(new Response(null, { status: 503 }));
      const dialog = await openConfirmation(user);
      expect(await dialog.findByText("We couldn't confirm the deletion")).toBeInTheDocument();
      leave();
      comeBack();
      const later = await openConfirmation(user);
      expect(later.getByText("We couldn't confirm the deletion")).toBeInTheDocument();
      fetcher.mockResolvedValueOnce(accept());
      await user.type(later.getByRole('textbox'), 'delete my account{Enter}');
      await waitFor(() => expect(openReceipt).toHaveBeenCalledWith(receiptToken));
    }
  );

  it("doesn't offer an unresolved deletion after another User has signed in", async () => {
    fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { user, leave, visitElsewhere, comeBack } = renderSettings();
    const dialog = await confirm(user);
    await dialog.findByText("We couldn't confirm the deletion");
    leave();
    signIn('user_grace');
    visitElsewhere();
    leave();
    signIn(null);
    comeBack();
    expect(screen.queryByRole('button', { name: 'Delete account' })).not.toBeInTheDocument();
  });

  it('starts a new visit without the message of a request that was never sent', async () => {
    getToken.mockResolvedValueOnce(null);
    const { user, leave, comeBack } = renderSettings();
    const dialog = await confirm(user);
    await dialog.findByText('Your session has ended');
    leave();
    comeBack();
    expect(
      (await openConfirmation(user)).queryByText('Your session has ended')
    ).not.toBeInTheDocument();
  });

  it('gets a link by trying again after a failure, even when signed out meanwhile', async () => {
    fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const { user, update } = renderSettings();
    const dialog = await confirm(user);
    expect(await dialog.findByText("We couldn't confirm the deletion")).toBeInTheDocument();
    expect(dialog.getByText(/It may have started/)).toBeInTheDocument();
    signIn(null);
    getToken.mockResolvedValue(null);
    update();
    fetcher.mockResolvedValueOnce(accept());
    await user.click(dialog.getByRole('button', { name: 'Delete my account' }));
    await waitFor(() => expect(openReceipt).toHaveBeenCalledWith(receiptToken));
  });

  it('admits that the progress is lost when the repeated request is refused', async () => {
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetcher.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const { user } = renderSettings();
    const dialog = await confirm(user);
    await dialog.findByText("We couldn't confirm the deletion");
    await user.click(dialog.getByRole('button', { name: 'Delete my account' }));
    expect(await dialog.findByText(/has probably started/)).toBeInTheDocument();
    expect(openReceipt).not.toHaveBeenCalled();
  });

  it('says that nothing was deleted when the session had already ended', async () => {
    getToken.mockResolvedValue(null);
    const { user } = renderSettings();
    const dialog = await confirm(user);
    expect(await dialog.findByText('Your session has ended')).toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('never erases another User who signed in after the confirmation', async () => {
    getToken.mockResolvedValue(credential('user_grace'));
    const { user } = renderSettings();
    const dialog = await confirm(user);
    expect(await dialog.findByText('Your session has ended')).toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('discards the confirmation when another User replaces the session', async () => {
    const { user, update } = renderSettings();
    const dialog = await openConfirmation(user);
    await user.type(dialog.getByRole('textbox'), 'delete my account');
    signIn('user_grace');
    update();
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect((await openConfirmation(user)).getByRole('textbox')).toHaveValue('');
  });

  it('never redirects a replacement session when an earlier erasure response arrives late', async () => {
    const respond = holdResponse();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = () => (
      <QueryClientProvider client={client}>
        <ProfileBootstrap />
        <ProfileSettingsPage />
      </QueryClientProvider>
    );
    const view = render(page());
    const user = userEvent.setup();
    await confirm(user);
    signIn('user_grace');
    getToken.mockResolvedValue(credential('user_grace'));
    view.rerender(page());
    let bodyRead: () => void = () => {};
    const parsed = new Promise<void>((resolve) => {
      bodyRead = resolve;
    });
    const response = accept();
    const readJson = response.json.bind(response);
    response.json = async () => {
      const value = await readJson();
      bodyRead();
      return value;
    };
    respond(response);
    await parsed;
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Delete account' })).toBeEnabled()
    );
    expect(openReceipt).not.toHaveBeenCalled();
  });

  it('is absent for a signed-out visitor', () => {
    signIn(null);
    renderSettings();
    expect(screen.queryByRole('button', { name: 'Delete account' })).not.toBeInTheDocument();
  });
});
