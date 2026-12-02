import { uploadQueueContextDependencies } from '#src/contexts/upload-queue-context.js';
import { wallpaperApiDependencies } from '#src/lib/api/wallpaper.js';
import { clerkDependencies } from '#src/dependencies/clerk.js';
import { queryDevtoolsDependencies } from '#src/dependencies/queryDevtools.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { authBridgeDependencies } from '#src/components/auth-bridge.js';
import { profileBootstrapDependencies } from '#src/components/profile-bootstrap.js';
import { themeProviderDependencies } from '#src/components/theme-provider.js';
import { sonnerDependencies } from '#src/components/ui/sonner.js';
import { replaceDependencies } from './replace-dependencies.js';
import { act, cleanup, render, screen } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { type ReactNode, StrictMode, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import App from '../src/App.js';

import type { UploadResult } from '#src/lib/api/wallpaper.js';

const session: { userId: string | undefined } = { userId: undefined };
replaceDependencies(clerkDependencies, {
  ClerkProvider: ({ children }: { children: ReactNode }) => children,
  useAuth: () => ({ userId: session.userId, isSignedIn: !!session.userId }),
});
replaceDependencies(queryDevtoolsDependencies, { ReactQueryDevtools: () => null });
replaceDependencies(routerDependencies, {
  RouterProvider: () => <InteractivePage />,
});
replaceDependencies(authBridgeDependencies, {
  AuthBridge: ({ children }: { children: ReactNode }) => children,
});
replaceDependencies(profileBootstrapDependencies, { ProfileBootstrap: () => null });
replaceDependencies(themeProviderDependencies, {
  ThemeProvider: ({ children }: { children: ReactNode }) => children,
});
replaceDependencies(sonnerDependencies, { Toaster: () => null });
replaceDependencies(wallpaperApiDependencies, {
  uploadWallpaperWithDetails: vi.fn(),
});

function InteractivePage() {
  const [expanded, setExpanded] = useState(false);
  const { addFiles, counts } = uploadQueueContextDependencies.useUploadQueue();
  return (
    <>
      <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        Catalogue card
      </button>
      <button type="button" onClick={() => addFiles([new File(['image'], 'image.jpg')])}>
        Upload
      </button>
      <output aria-label="Queued files">{counts.total}</output>
    </>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('retains interactive page state and focus when the initial Owner identity resolves', async () => {
  session.userId = undefined;
  const view = render(
    <StrictMode>
      <App />
    </StrictMode>
  );
  const card = screen.getByRole('button', { name: 'Catalogue card' });
  await userEvent.setup().click(card);
  expect(card).toHaveAttribute('aria-expanded', 'true');
  expect(card).toHaveFocus();
  session.userId = 'owner-a';
  view.rerender(
    <StrictMode>
      <App />
    </StrictMode>
  );
  expect(screen.getByRole('button', { name: 'Catalogue card' })).toBe(card);
  expect(card).toHaveAttribute('aria-expanded', 'true');
  expect(card).toHaveFocus();
});

it('replaces only the queue on account changes and cancels its previous Owner work', async () => {
  session.userId = 'owner-a';
  const requests: {
    signal: AbortSignal | null | undefined;
    resolve: (result: UploadResult) => void;
  }[] = [];
  vi.mocked(wallpaperApiDependencies.uploadWallpaperWithDetails).mockImplementation(
    (_file, _key, signal) =>
      new Promise((resolve) => {
        requests.push({ signal, resolve });
      })
  );
  const view = render(
    <StrictMode>
      <App />
    </StrictMode>
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'Upload' }));
  const card = screen.getByRole('button', { name: 'Catalogue card' });
  await user.click(card);
  expect(requests).toHaveLength(1);
  view.rerender(
    <StrictMode>
      <App />
    </StrictMode>
  );
  expect(requests[0].signal?.aborted).toBe(false);
  expect(screen.getByLabelText('Queued files')).toHaveTextContent('1');
  session.userId = 'owner-b';
  view.rerender(
    <StrictMode>
      <App />
    </StrictMode>
  );
  expect(requests[0].signal?.aborted).toBe(true);
  expect(screen.getByLabelText('Queued files')).toHaveTextContent('0');
  expect(screen.getByRole('button', { name: 'Catalogue card' })).toBe(card);
  expect(card).toHaveAttribute('aria-expanded', 'true');
  expect(card).toHaveFocus();
  await act(async () =>
    requests[0].resolve({
      success: true,
      isDuplicate: false,
      response: { wallpaperId: 'old-owner-wallpaper', uploadState: 'published' },
    })
  );
  expect(screen.getByLabelText('Queued files')).toHaveTextContent('0');
  await user.click(screen.getByRole('button', { name: 'Upload' }));
  expect(requests).toHaveLength(2);
  expect(requests[1].signal?.aborted).toBe(false);
  expect(screen.getByLabelText('Queued files')).toHaveTextContent('1');
  view.unmount();
  expect(requests[1].signal?.aborted).toBe(true);
});
