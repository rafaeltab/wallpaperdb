import { createFileRoute } from '@tanstack/react-router';
import { ProfileRouteError, ProfileRoutePending } from '#src/components/profile/profile-route-state.js';

import { ProfileNotFoundPage } from '#src/components/profile/profile-not-found-page.js';
import { redirectProfileIdToCanonical } from '#src/features/public-profile/adapters/routes.js';

export const Route = createFileRoute('/profiles/id/$profileId')({
  loader: ({ context, params }) =>
    redirectProfileIdToCanonical(context.queryClient, params.profileId),
  notFoundComponent: ProfileNotFoundPage,
  errorComponent: ProfileRouteError,
  pendingComponent: ProfileRoutePending,
  pendingMs: 0,
});
