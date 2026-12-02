import { clerkDependencies } from '#src/dependencies/clerk.js';
import { queryDependencies } from '#src/dependencies/query.js';
import { userProfileDependencies } from '#src/lib/api/user.js';
import { pictureImportPollInterval, shouldClearOwnerProfile } from '#src/features/profile-management/index.js';

import { useIsMutating, useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';

import {
  ownerProfileQueryRoot as profileQueryRoot,
  profileQueryKey,
} from '#src/features/profile-management/adapters/query.js';
export { profileQueryKey } from '#src/features/profile-management/adapters/query.js';

export function ProfileBootstrap() {
  const { getToken, isLoaded, isSignedIn, userId } = clerkDependencies.useAuth();
  const queryClient = queryDependencies.useQueryClient();
  const previousUserId = useRef<string | null>(null);
  const activeUserId = isLoaded && isSignedIn ? userId : null;
  const writing = useIsMutating({ mutationKey: profileQueryKey(activeUserId ?? '') }) > 0;

  useEffect(() => {
    if (!isLoaded) return;

    const previous = previousUserId.current;
    if (shouldClearOwnerProfile(previous, activeUserId, isLoaded)) {
      void queryClient.cancelQueries({ queryKey: profileQueryRoot });
      queryClient.removeQueries({ queryKey: profileQueryRoot });
    }
    previousUserId.current = activeUserId;
  }, [activeUserId, isLoaded, queryClient]);

  useQuery({
    queryKey: profileQueryKey(activeUserId ?? ''),
    queryFn: ({ signal }) =>
      userProfileDependencies.userApi.ensureProfile({
        signal,
        expectedProfileId: activeUserId ?? undefined,
        tokenProvider: getToken,
      }),
    enabled: Boolean(activeUserId),
    staleTime: Infinity,
    refetchInterval: (query) =>
      pictureImportPollInterval(query.state.data?.pictureImportStatus, writing),
  });

  return null;
}

export const profileBootstrapDependencies = { ProfileBootstrap };
