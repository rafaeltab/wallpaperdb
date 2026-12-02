import { gatewayDependencies } from '#src/lib/graphql/client.js';

import { GET_PROFILE, GET_PROFILE_BY_HANDLE, SEARCH_PROFILES } from '#src/lib/graphql/queries.js';
import type { HandleResolution, Profile, ProfileConnection } from '#src/lib/graphql/types.js';

interface GetProfileResponse {
  profile: Profile | null;
}

interface GetProfileByHandleResponse {
  profileByHandle: HandleResolution | null;
}

export async function fetchProfileById(profileId: string): Promise<Profile | null> {
  const data = await gatewayDependencies.request<GetProfileResponse>(GET_PROFILE, { id: profileId });
  return data.profile;
}

export async function fetchProfileByHandle(handle: string): Promise<HandleResolution | null> {
  const data = await gatewayDependencies.request<GetProfileByHandleResponse>(GET_PROFILE_BY_HANDLE, { handle });
  return data.profileByHandle;
}

export async function searchProfiles(
  query: string,
  after: string | null = null
): Promise<ProfileConnection> {
  const data = await gatewayDependencies.request<{ searchProfiles: ProfileConnection }>(SEARCH_PROFILES, {
    query,
    first: 10,
    after,
  });
  return data.searchProfiles;
}
