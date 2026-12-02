import { clerkDependencies } from '#src/dependencies/clerk.js';
import { queryDevtoolsDependencies } from '#src/dependencies/queryDevtools.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { authBridgeDependencies } from '#src/components/auth-bridge.js';
import { themeProviderDependencies } from '#src/components/theme-provider.js';
import { sonnerDependencies } from '#src/components/ui/sonner.js';
import { uploadQueueToastManagerDependencies } from '#src/components/upload/upload-queue-toast-manager.js';
import { uploadQueueContextDependencies } from '#src/contexts/upload-queue-context.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { replaceDependencies } from './replace-dependencies.js';
import { render, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../src/App.js';

const { ensureProfile, getToken } = (() => ({
  ensureProfile: vi.fn(),
  getToken: vi.fn(async () => 'test-token'),
}))();

replaceDependencies(clerkDependencies, {
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({
    getToken,
    isLoaded: true,
    isSignedIn: true,
    userId: 'user_app',
  }),
  useClerk: () => ({ signOut: vi.fn() }),
  useUser: () => ({
    user: {
      fullName: 'App User',
      imageUrl: 'https://example.test/avatar.png',
      primaryEmailAddress: null,
    },
  }),
});

// This test only verifies that the production App tree mounts ProfileBootstrap.
// Stub unrelated providers so their routing, toast, and upload behavior cannot
// turn this focused wiring check into a slow whole-application integration test.
replaceDependencies(queryDevtoolsDependencies, { ReactQueryDevtools: () => null });
replaceDependencies(routerDependencies, {

  RouterProvider: () => null,
});
replaceDependencies(authBridgeDependencies, {
  AuthBridge: ({ children }: { children: ReactNode }) => children,
});
replaceDependencies(themeProviderDependencies, {
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});
replaceDependencies(sonnerDependencies, { Toaster: () => null });
replaceDependencies(uploadQueueToastManagerDependencies, {
  UploadQueueToastManager: () => null,
});
replaceDependencies(uploadQueueContextDependencies, {
  UploadQueueProvider: ({ children }: { children: ReactNode }) => children,
});

replaceDependencies(userProfileDependencies, {  userApi: { ensureProfile } });

describe('App', () => {
  beforeEach(() => {
    ensureProfile.mockResolvedValue({
      id: 'user_app',
      handle: 'app-user',
      displayName: 'App User',
      biographyMarkdown: '',
      pictureAssetId: null,
      version: 1,
      createdAt: '2026-09-03T00:00:00.000Z',
      updatedAt: '2026-09-03T00:00:00.000Z',
    });
    window.history.pushState({}, '', '/web/');
  });

  it('ensures the signed-in User Profile from the production provider tree', async () => {
    render(<App />);

    await waitFor(() =>
      expect(ensureProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedProfileId: 'user_app',
          tokenProvider: getToken,
        })
      )
    );
  });
});
