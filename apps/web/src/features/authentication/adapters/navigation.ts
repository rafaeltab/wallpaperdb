import { routerDependencies } from '#src/dependencies/router.js';
import { env } from '#src/env.js';

import { useCallback } from 'react';
import { buildAuthUrl, postAuthDestination } from '../index.js';

export function useAuthNavigation(redirectUrl: string) {
  const navigate = routerDependencies.useNavigate();
  const finalizeNavigation = useCallback(
    async ({
      session,
      decorateUrl,
    }: {
      session?: { currentTask?: unknown } | null;
      decorateUrl: (url: string) => string;
    }) => {
      const destination = postAuthDestination(
        session?.currentTask ? redirectUrl : decorateUrl(redirectUrl),
        Boolean(session?.currentTask)
      );
      if (destination.kind === 'document') window.location.href = destination.url;
      else if (destination.kind === 'route') void navigate({ to: destination.url });
    },
    [navigate, redirectUrl]
  );
  return {
    oauthUrls: {
      redirectUrl: buildAuthUrl(env.VITE_BASE_PATH || '', redirectUrl),
      redirectCallbackUrl: buildAuthUrl(env.VITE_BASE_PATH || '', '/sso-callback'),
    },
    finalizeNavigation,
  };
}
