import { ClerkProvider, useAuth } from '@clerk/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ReactQueryDevtools } from '@tanstack/react-query-devtools';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { useState } from 'react';
import { AuthBridge } from '@/components/auth-bridge';
import { ErasureReceiptPage } from '@/components/erasure/erasure-receipt-page';
import { ProfileBootstrap } from '@/components/profile-bootstrap';
import { ThemeProvider } from '@/components/theme-provider';
import { Toaster } from '@/components/ui/sonner';
import { UploadQueueProvider } from '@/contexts/upload-queue-context';
import { receiptTokenInLocation } from '@/features/account-erasure/adapters/location';
import { routeTree } from './routeTree.gen';

const PUBLISHABLE_KEY = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY;
const CLERK_DOMAIN = import.meta.env.VITE_CLERK_DOMAIN?.trim();
const CLERK_IS_SATELLITE = import.meta.env.VITE_CLERK_IS_SATELLITE === 'true';
const CLERK_SIGN_IN_URL = import.meta.env.VITE_CLERK_SIGN_IN_URL?.trim();
const CLERK_SIGN_UP_URL = import.meta.env.VITE_CLERK_SIGN_UP_URL?.trim();
const CLERK_SIGN_IN_FALLBACK_REDIRECT_URL =
  import.meta.env.VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL?.trim();
const CLERK_SIGN_UP_FALLBACK_REDIRECT_URL =
  import.meta.env.VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL?.trim();

function buildAppPath(path: string): string {
  const basePath = import.meta.env.VITE_BASE_PATH || '';
  const normalizedBasePath = basePath === '/' ? '' : basePath.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  return `${normalizedBasePath}${normalizedPath}` || '/';
}

const clerkProviderProps = {
  publishableKey: PUBLISHABLE_KEY,
  signInUrl: CLERK_SIGN_IN_URL || buildAppPath('/sign-in'),
  signUpUrl: CLERK_SIGN_UP_URL || buildAppPath('/sign-up'),
  signInFallbackRedirectUrl: CLERK_SIGN_IN_FALLBACK_REDIRECT_URL || buildAppPath('/'),
  signUpFallbackRedirectUrl: CLERK_SIGN_UP_FALLBACK_REDIRECT_URL || buildAppPath('/'),
  afterSignOutUrl: buildAppPath('/'),
  ...(CLERK_IS_SATELLITE && CLERK_DOMAIN
    ? { isSatellite: true as const, domain: CLERK_DOMAIN }
    : {}),
};

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60,
      gcTime: 1000 * 60 * 5,
      refetchOnWindowFocus: false,
    },
  },
});

const router = createRouter({
  routeTree,
  basepath: import.meta.env.VITE_BASE_PATH || '/',
  context: {
    queryClient,
  },
  defaultPreload: 'intent',
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}

function SessionUploadQueue({ children }: { children: React.ReactNode }) {
  const { userId } = useAuth();
  return <UploadQueueProvider ownerId={userId}>{children}</UploadQueueProvider>;
}

/** Clerk stays out of the receipt's document: its session ends during the erasure, and the address
 * holds a secret that Clerk could pass on in a redirect. */
function ReceiptApp({ receiptToken }: { receiptToken: string }) {
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeProvider defaultTheme="system" storageKey="wallpaperdb-theme">
        <ErasureReceiptPage receiptToken={receiptToken} />
      </ThemeProvider>
    </QueryClientProvider>
  );
}

function App() {
  const [receiptToken] = useState(receiptTokenInLocation);
  if (receiptToken !== null) return <ReceiptApp receiptToken={receiptToken} />;
  if (!PUBLISHABLE_KEY) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <div className="max-w-md text-center">
          <h1 className="text-2xl font-bold text-destructive mb-2">Configuration Error</h1>
          <p className="text-muted-foreground">
            Missing Clerk publishable key. Set VITE_CLERK_PUBLISHABLE_KEY in your .env file.
          </p>
        </div>
      </div>
    );
  }

  return (
    <ClerkProvider {...clerkProviderProps}>
      <QueryClientProvider client={queryClient}>
        <AuthBridge>
          <ProfileBootstrap />
          <ThemeProvider defaultTheme="system" storageKey="wallpaperdb-theme">
            <SessionUploadQueue>
              <RouterProvider router={router} />
              <Toaster />
              <ReactQueryDevtools initialIsOpen={false} />
            </SessionUploadQueue>
          </ThemeProvider>
        </AuthBridge>
      </QueryClientProvider>
    </ClerkProvider>
  );
}

export default App;
