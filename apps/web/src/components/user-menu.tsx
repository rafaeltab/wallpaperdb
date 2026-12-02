import { clerkDependencies } from '#src/dependencies/clerk.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { env } from '#src/env.js';

import { LogIn, LogOut, UserIcon } from 'lucide-react';
import { ProfilePicture } from '#src/components/profile/profile-picture.js';
import { Button } from '#src/components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '#src/components/ui/dropdown-menu.js';
import { useOwnerProfile } from '#src/hooks/use-owner-profile.js';

function buildUrl(path: string): string {
  const basePath = env.VITE_BASE_PATH || '';
  const full = `${basePath}${path.startsWith('/') ? '' : '/'}${path}`;
  return full.replace(/\/+/g, '/') || '/';
}

export function UserMenu() {
  const { isSignedIn, isLoaded, userId } = clerkDependencies.useAuth();
  const { user } = clerkDependencies.useUser();
  const { signOut } = clerkDependencies.useClerk();
  const { profile: owner } = useOwnerProfile(isSignedIn ? (userId ?? '') : '');

  if (!isLoaded) {
    return null;
  }

  if (!isSignedIn) {
    return (
      <Button asChild variant="ghost" size="sm">
        <routerDependencies.Link to="/sign-in" data-testid="user-menu-sign-in-link">
          <LogIn className="mr-2 h-4 w-4" />
          Sign in
        </routerDependencies.Link>
      </Button>
    );
  }

  if (!user) return null;
  const displayName =
    owner?.displayName || user.fullName || user.primaryEmailAddress?.emailAddress || 'Your Profile';
  const profile = owner ?? { id: userId ?? 'current-user', displayName, pictureAssetId: null };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button data-testid="user-menu-trigger" variant="ghost" size="sm" className="gap-2">
          <ProfilePicture
            profile={profile}
            className="flex size-6 shrink-0 items-center justify-center rounded-full object-cover text-xs font-medium text-white"
          />
          <span data-testid="user-menu-user-name" className="hidden sm:inline">
            {displayName}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48 min-w-48">
        <DropdownMenuItem asChild className="whitespace-nowrap" disabled={!userId}>
          <routerDependencies.Link
            to="/profiles/id/$profileId"
            params={{ profileId: userId ?? '' }}
            aria-label="Your profile"
          >
            <UserIcon className="h-4 w-4" />
            Your profile
          </routerDependencies.Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="whitespace-nowrap"
          onClick={() => void signOut({ redirectUrl: buildUrl('/') })}
        >
          <LogOut className="h-4 w-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export const userMenuDependencies = { UserMenu };
