import { clerkDependencies } from '#src/dependencies/clerk.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { replaceDependencies } from '../replace-dependencies.js';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockAuthenticateWithRedirectCallback = vi.fn(({ signInForceRedirectUrl, signUpForceRedirectUrl }) => (
  <div
    data-testid="authenticate-callback"
    data-sign-in-redirect-url={signInForceRedirectUrl}
    data-sign-up-redirect-url={signUpForceRedirectUrl}
  />
));

replaceDependencies(clerkDependencies, {
  AuthenticateWithRedirectCallback: (props: Record<string, string>) => mockAuthenticateWithRedirectCallback(props),
});

const mockUseSearch = vi.fn(() => ({}));

replaceDependencies(routerDependencies, {
  useNavigate: () => vi.fn(),
});

import { Route, SSOCallbackPage } from '#src/routes/sso-callback.js';
replaceDependencies(Route, { useSearch: mockUseSearch });

describe('SSOCallbackPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseSearch.mockReturnValue({});
  });

  it('renders the AuthenticateWithRedirectCallback component', () => {
    render(<SSOCallbackPage />);

    expect(screen.getByTestId('authenticate-callback')).toBeInTheDocument();
  });

  it('passes default redirect URL when no redirect param is present', () => {
    mockUseSearch.mockReturnValue({});

    render(<SSOCallbackPage />);

    expect(mockAuthenticateWithRedirectCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        signInForceRedirectUrl: expect.stringMatching(/\/(web\/)?$/),
        signUpForceRedirectUrl: expect.stringMatching(/\/(web\/)?$/),
      }),
    );
  });

  it('passes the redirect search param to AuthenticateWithRedirectCallback', () => {
    mockUseSearch.mockReturnValue({ redirect: '/upload' });

    render(<SSOCallbackPage />);

    expect(mockAuthenticateWithRedirectCallback).toHaveBeenCalledWith(
      expect.objectContaining({
        signInForceRedirectUrl: expect.stringContaining('upload'),
        signUpForceRedirectUrl: expect.stringContaining('upload'),
      }),
    );
  });

  it('displays signing in text', () => {
    render(<SSOCallbackPage />);

    expect(screen.getByText(/signing in/i)).toBeInTheDocument();
  });
});
