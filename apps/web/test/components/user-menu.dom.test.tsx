import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('@clerk/react', () => ({
  useAuth: vi.fn(),
  useUser: vi.fn(),
  useClerk: vi.fn(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to,
    params,
    ...props
  }: {
    children: React.ReactNode;
    to: string;
    params?: Record<string, string>;
  }) => (
    <a
      href={Object.entries(params ?? {}).reduce(
        (href, [key, value]) => href.replace(`$${key}`, value),
        to
      )}
      {...props}
    >
      {children}
    </a>
  ),
}));

import { useAuth, useClerk, useUser } from '@clerk/react';
import { UserMenu } from '@/components/user-menu';
import { profileQueryKey } from '@/components/profile-bootstrap';
import { componentTests } from '../helpers/tags';

describe('UserMenu', componentTests, () => {
  const mockSignOut = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    (useClerk as Mock).mockReturnValue({ signOut: mockSignOut });
  });

  it('shows Sign in button when user is signed out', () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: false, isLoaded: true });
    (useUser as Mock).mockReturnValue({ user: null, isLoaded: true });

    render(<UserMenu />);

    expect(screen.getByTestId('user-menu-sign-in-link')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /sign in/i })).toHaveAttribute('href', '/sign-in');
  });

  it('returns null when auth is not loaded', () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: false, isLoaded: false });
    (useUser as Mock).mockReturnValue({ user: null, isLoaded: false });

    const { container } = render(<UserMenu />);

    expect(container.innerHTML).toBe('');
  });

  it('shows user name when signed in', () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true });
    (useUser as Mock).mockReturnValue({
      isLoaded: true,
      user: {
        fullName: 'John Doe',
        imageUrl: 'https://example.com/avatar.jpg',
        primaryEmailAddress: { emailAddress: 'john@example.com' },
      },
    });

    render(<UserMenu />);

    expect(screen.getByTestId('user-menu-trigger')).toBeInTheDocument();
    expect(screen.getByTestId('user-menu-user-name')).toHaveTextContent('John Doe');
    expect(screen.getByText('John Doe')).toBeInTheDocument();
  });

  it('never shows the email address of a user without a name', () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true });
    (useUser as Mock).mockReturnValue({
      isLoaded: true,
      user: { fullName: null, primaryEmailAddress: { emailAddress: 'john@example.com' } },
    });

    const { container } = render(<UserMenu />);

    expect(screen.getByTestId('user-menu-user-name')).toHaveTextContent('Your Profile');
    expect(container.innerHTML).not.toContain('john@example.com');
  });

  it('uses WallpaperDB owner pictures and generated avatars without returning to the Clerk image', async () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true, userId: 'user_123' });
    (useUser as Mock).mockReturnValue({
      user: { fullName: 'Ada Lovelace', imageUrl: 'https://clerk.example/avatar.png' },
    });
    const client = new QueryClient();
    const { container } = render(
      <QueryClientProvider client={client}>
        <UserMenu />
      </QueryClientProvider>
    );
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    await act(() =>
      client.setQueryData(profileQueryKey('user_123'), {
        id: 'user_123',
        displayName: 'Ada Lovelace',
        pictureAssetId: 'owner_picture',
        version: 2,
      })
    );
    expect(screen.getByRole('status')).toHaveTextContent('Loading profile picture');
    expect(screen.getByAltText("Ada Lovelace's profile picture")).toHaveAttribute(
      'src',
      '/asset/assets/owner_picture?w=24&h=24&format=webp&range=sdr&gamut=srgb'
    );
    expect(screen.getByTestId('user-menu-trigger')).toHaveAccessibleName(
      "Ada Lovelace's profile picture Ada Lovelace"
    );
    await act(() =>
      client.setQueryData(profileQueryKey('user_123'), {
        id: 'user_123',
        displayName: 'Ada Lovelace',
        pictureAssetId: null,
        version: 3,
      })
    );
    expect(screen.getByRole('img')).toHaveTextContent('AL');
    expect(container.querySelector('img[src*="clerk.example"]')).toBeNull();
  });

  it('shows sign out option in dropdown when signed in', async () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true });
    (useUser as Mock).mockReturnValue({
      isLoaded: true,
      user: {
        fullName: 'Jane Smith',
        imageUrl: 'https://example.com/avatar2.jpg',
        primaryEmailAddress: { emailAddress: 'jane@example.com' },
      },
    });

    const user = userEvent.setup();
    render(<UserMenu />);

    const trigger = screen.getByRole('button', { name: /jane smith/i });
    await user.click(trigger);

    expect(screen.getByRole('menuitem', { name: /sign out/i })).toBeInTheDocument();
  });

  it('links to the signed-in user profile instead of settings', async () => {
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true, userId: 'user_jane' });
    (useUser as Mock).mockReturnValue({
      isLoaded: true,
      user: {
        fullName: 'Jane Smith',
        imageUrl: 'https://example.com/avatar2.jpg',
        primaryEmailAddress: { emailAddress: 'jane@example.com' },
      },
    });

    const user = userEvent.setup();
    render(<UserMenu />);

    const trigger = screen.getByRole('button', { name: /jane smith/i });
    await user.click(trigger);

    const profileItem = screen.getByRole('menuitem', { name: /your profile/i });
    expect(profileItem).toHaveAttribute('href', '/profiles/id/user_jane');
    expect(screen.queryByRole('menuitem', { name: /profile settings/i })).not.toBeInTheDocument();
  });

  it('calls signOut when sign out is clicked', async () => {
    mockSignOut.mockResolvedValue(undefined);
    (useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true });
    (useUser as Mock).mockReturnValue({
      isLoaded: true,
      user: {
        fullName: 'Jane Smith',
        imageUrl: 'https://example.com/avatar2.jpg',
        primaryEmailAddress: { emailAddress: 'jane@example.com' },
      },
    });

    const user = userEvent.setup();
    render(<UserMenu />);

    const trigger = screen.getByRole('button', { name: /jane smith/i });
    await user.click(trigger);

    const signOutItem = screen.getByRole('menuitem', { name: /sign out/i });
    await user.click(signOutItem);

    expect(mockSignOut).toHaveBeenCalledWith({ redirectUrl: '/web/' });
  });
});
