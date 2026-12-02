import { graphqlQueryOptions } from '#src/features/request-admission/adapters/graphql.js';
import { queryOptions } from '@tanstack/react-query';
import { fetchProfileByHandle, fetchProfileById } from '#src/lib/graphql/profiles.js';

export function profileByHandleQueryOptions(handle: string) {
  return queryOptions({
    ...graphqlQueryOptions,
    queryKey: ['public-profile', 'handle', handle] as const,
    queryFn: () => fetchProfileByHandle(handle),
    staleTime: 0,
  });
}

export function profileByIdQueryOptions(profileId: string) {
  return queryOptions({
    ...graphqlQueryOptions,
    queryKey: ['public-profile', 'id', profileId] as const,
    queryFn: () => fetchProfileById(profileId),
  });
}
