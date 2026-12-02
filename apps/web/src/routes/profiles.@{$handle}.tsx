import { createFileRoute } from '@tanstack/react-router';
import {
  ProfileRouteError,
  ProfileRoutePending,
  ProfileQueryStatus,
} from '#src/components/profile/profile-route-state.js';

import { ProfileNotFoundPage } from '#src/components/profile/profile-not-found-page.js';
import { PublicProfilePage } from '#src/components/profile/public-profile-page.js';
import { loadCanonicalProfile } from '#src/features/public-profile/adapters/routes.js';

export const Route = createFileRoute('/profiles/@{$handle}')({
  loader: ({ context, params }) => loadCanonicalProfile(context.queryClient, params.handle),
  component: CanonicalProfileRoute,
  notFoundComponent: ProfileNotFoundPage,
  errorComponent: ProfileRouteError,
  pendingComponent: ProfileRoutePending,
  pendingMs: 0,
});

function CanonicalProfileRoute() {
  const profile = Route.useLoaderData();
  return (
    <>
      <ProfileQueryStatus />
      <PublicProfilePage profile={profile} />
    </>
  );
}
