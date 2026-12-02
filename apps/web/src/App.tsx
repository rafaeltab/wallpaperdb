import { createRouter } from '@tanstack/react-router';
import { clerkDependencies } from '#src/dependencies/clerk.js';
import { queryDevtoolsDependencies } from '#src/dependencies/queryDevtools.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { authBridgeDependencies } from '#src/components/auth-bridge.js';
import { profileBootstrapDependencies } from '#src/components/profile-bootstrap.js';
import { themeProviderDependencies } from '#src/components/theme-provider.js';
import { sonnerDependencies } from '#src/components/ui/sonner.js';
import { uploadQueueContextDependencies } from '#src/contexts/upload-queue-context.js';
import { routeTree } from './routeTree.gen.js';
import { env } from '#src/env.js';

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

const PUBLISHABLE_KEY = env.VITE_CLERK_PUBLISHABLE_KEY;
const CLERK_DOMAIN = env.VITE_CLERK_DOMAIN?.trim();
const CLERK_IS_SATELLITE = env.VITE_CLERK_IS_SATELLITE === 'true';
const CLERK_SIGN_IN_URL = env.VITE_CLERK_SIGN_IN_URL?.trim();
const CLERK_SIGN_UP_URL = env.VITE_CLERK_SIGN_UP_URL?.trim();
const CLERK_SIGN_IN_FALLBACK_REDIRECT_URL =
  env.VITE_CLERK_SIGN_IN_FALLBACK_REDIRECT_URL?.trim();
const CLERK_SIGN_UP_FALLBACK_REDIRECT_URL =
  env.VITE_CLERK_SIGN_UP_FALLBACK_REDIRECT_URL?.trim();

function buildAppPath(path: string): string {
  const basePath = env.VITE_BASE_PATH || '';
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
  routeTree: routeTree,
  basepath: env.VITE_BASE_PATH || '/',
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
  const { userId } = clerkDependencies.useAuth();
  return <uploadQueueContextDependencies.UploadQueueProvider ownerId={userId}>{children}</uploadQueueContextDependencies.UploadQueueProvider>;
}

function App() {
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
    <clerkDependencies.ClerkProvider {...clerkProviderProps}>
      <QueryClientProvider client={queryClient}>
        <authBridgeDependencies.AuthBridge>
          <profileBootstrapDependencies.ProfileBootstrap />
          <themeProviderDependencies.ThemeProvider defaultTheme="system" storageKey="wallpaperdb-theme">
            <SessionUploadQueue>
              <routerDependencies.RouterProvider router={router} />
              <sonnerDependencies.Toaster />
              <queryDevtoolsDependencies.ReactQueryDevtools initialIsOpen={false} />
            </SessionUploadQueue>
          </themeProviderDependencies.ThemeProvider>
        </authBridgeDependencies.AuthBridge>
      </QueryClientProvider>
    </clerkDependencies.ClerkProvider>
  );
}

export default App;
