import { createFileRoute } from '@tanstack/react-router';
import { ProfileRouteError, ProfileRoutePending } from '#src/components/profile/profile-route-state.js';

import { ProfileNotFoundPage } from '#src/components/profile/profile-not-found-page.js';
import { redirectHandleToCanonical } from '#src/features/public-profile/adapters/routes.js';

export const Route = createFileRoute('/profiles/$handle')({
  loader: ({ context, params }) => redirectHandleToCanonical(context.queryClient, params.handle),
  notFoundComponent: ProfileNotFoundPage,
  errorComponent: ProfileRouteError,
  pendingComponent: ProfileRoutePending,
  pendingMs: 0,
});
