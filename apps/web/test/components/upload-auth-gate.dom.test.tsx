import { clerkDependencies } from '#src/dependencies/clerk.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { uploadAuthGateDependencies } from '#src/components/upload-auth-gate.js';
import { replaceDependencies } from '../replace-dependencies.js';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

replaceDependencies(clerkDependencies, {
  useAuth: vi.fn(),
});

replaceDependencies(routerDependencies, {
  Link: ({
    children,
    to,
    search,
    ...props
  }: {
    children: React.ReactNode;
    to: string;
    search?: Record<string, string>;
  }) => {
    const params = search ? new URLSearchParams(search).toString() : '';
    const href = params ? `${to}?${params}` : to;
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  },
  useNavigate: () => vi.fn(),
  useRouter: () => ({ state: { location: { pathname: '/upload' } } }),
});

describe('UploadAuthGate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows sign-in CTA when user is not signed in', () => {
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isSignedIn: false, isLoaded: true });

    render(
      <uploadAuthGateDependencies.UploadAuthGate>
        <div>Upload UI</div>
      </uploadAuthGateDependencies.UploadAuthGate>,
    );

    expect(screen.getByTestId('upload-auth-gate')).toBeInTheDocument();
    expect(screen.getByTestId('upload-auth-gate-sign-in-link')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /sign in to upload/i })).toHaveAttribute(
      'href',
      '/sign-in?redirect=%2Fupload',
    );
    expect(screen.queryByText('Upload UI')).not.toBeInTheDocument();
  });

  it('renders children when user is signed in', () => {
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isSignedIn: true, isLoaded: true });

    render(
      <uploadAuthGateDependencies.UploadAuthGate>
        <div>Upload UI</div>
      </uploadAuthGateDependencies.UploadAuthGate>,
    );

    expect(screen.getByText('Upload UI')).toBeInTheDocument();
    expect(screen.queryByText(/sign in to upload/i)).not.toBeInTheDocument();
  });

  it('returns null when auth is not loaded', () => {
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isSignedIn: false, isLoaded: false });

    const { container } = render(
      <uploadAuthGateDependencies.UploadAuthGate>
        <div>Upload UI</div>
      </uploadAuthGateDependencies.UploadAuthGate>,
    );

    expect(container.innerHTML).toBe('');
  });

  it('shows descriptive text explaining the user needs to sign in', () => {
    (clerkDependencies.useAuth as Mock).mockReturnValue({ isSignedIn: false, isLoaded: true });

    render(
      <uploadAuthGateDependencies.UploadAuthGate>
        <div>Upload UI</div>
      </uploadAuthGateDependencies.UploadAuthGate>,
    );

    expect(screen.getByText(/sign in to upload wallpapers/i)).toBeInTheDocument();
  });
});
