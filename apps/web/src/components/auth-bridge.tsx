import { clerkDependencies } from '#src/dependencies/clerk.js';

import { useEffect } from 'react';
import { clearTokenProvider, setTokenProvider } from '#src/lib/auth/token-provider.js';

export function AuthBridge({ children }: { children: React.ReactNode }) {
  const { getToken, isLoaded } = clerkDependencies.useAuth();

  useEffect(() => {
    if (isLoaded) {
      setTokenProvider(getToken);
    }
    return () => {
      clearTokenProvider();
    };
  }, [getToken, isLoaded]);

  return <>{children}</>;
}

export const authBridgeDependencies = { AuthBridge };
