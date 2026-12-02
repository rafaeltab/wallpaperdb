import { createFileRoute } from '@tanstack/react-router';
import { clerkDependencies } from '#src/dependencies/clerk.js';
import { env } from '#src/env.js';
import { buildAuthUrl } from '#src/features/authentication/index.js';

import { Loader2 } from 'lucide-react';

export const Route = createFileRoute('/sso-callback')({
  component: SSOCallbackPage,
  validateSearch: (search: Record<string, unknown>): { redirect?: string } => ({
    redirect: typeof search.redirect === 'string' ? search.redirect : undefined,
  }),
});

export function SSOCallbackPage() {
  const search = Route.useSearch();
  const redirectUrl = buildAuthUrl(env.VITE_BASE_PATH || '', search.redirect || '/');

  return (
    <div className="flex min-h-[calc(100svh-var(--header-height))] items-center justify-center">
      <div className="flex flex-col items-center gap-2">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Signing in...</p>
      </div>
      <clerkDependencies.AuthenticateWithRedirectCallback
        signInForceRedirectUrl={redirectUrl}
        signUpForceRedirectUrl={redirectUrl}
      />
    </div>
  );
}
