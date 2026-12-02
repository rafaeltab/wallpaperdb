import { clerkDependencies } from '#src/dependencies/clerk.js';
import { routerDependencies } from '#src/dependencies/router.js';
import { userProfileDependencies } from '#src/lib/api/user.js';

import { useQuery } from '@tanstack/react-query';

import { ArrowUpRight, Eye, Loader2 } from 'lucide-react';
import { useState } from 'react';
import { profileQueryKey } from '#src/components/profile-bootstrap.js';
import { Alert, AlertDescription } from '#src/components/ui/alert.js';
import { Button } from '#src/components/ui/button.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '#src/components/ui/card.js';
import type { Profile } from '#src/lib/api/user.js';
import { ProfileAliasSettings } from './profile-alias-settings.js';
import { ProfileBiography } from './profile-biography.js';
import { ProfileDialog } from './profile-dialog.js';
import { ProfileInlineField } from './profile-inline-field.js';
import { ProfileOverview } from './profile-overview.js';
import { ProfilePicture } from './profile-picture.js';
import { ProfilePictureSettings } from './profile-picture-settings.js';

export function ProfileSettingsPage() {
  const { getToken, isLoaded, isSignedIn, userId } = clerkDependencies.useAuth();
  const activeUserId = isLoaded && isSignedIn ? userId : null;
  const profileQuery = useQuery({
    queryKey: profileQueryKey(activeUserId ?? ''),
    queryFn: ({ signal }) =>
      userProfileDependencies.userApi.ensureProfile({
        signal,
        expectedProfileId: activeUserId ?? undefined,
        tokenProvider: getToken,
      }),
    enabled: Boolean(activeUserId),
    staleTime: Infinity,
  });

  if (!isLoaded) return null;
  if (!isSignedIn || !activeUserId) {
    return (
      <div className="mx-auto max-w-xl px-4 py-12">
        <Card>
          <CardHeader>
            <CardTitle>Sign in to edit your Profile</CardTitle>
            <CardDescription>Profile settings are available to signed-in Users.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <routerDependencies.Link to="/sign-in" search={{ redirect: '/settings/profile' }}>
                Sign in
              </routerDependencies.Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }
  if (!profileQuery.data) {
    if (profileQuery.isError) {
      return (
        <div className="mx-auto max-w-xl px-4 py-12">
          <Alert variant="destructive">
            <AlertDescription className="flex items-center justify-between gap-4">
              Unable to load your Profile.
              <Button variant="outline" size="sm" onClick={() => void profileQuery.refetch()}>
                Try again
              </Button>
            </AlertDescription>
          </Alert>
        </div>
      );
    }
    return (
      <output className="flex min-h-48 items-center justify-center" aria-label="Loading Profile">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </output>
    );
  }

  return (
    <ProfileEditor
      key={profileQuery.data.id}
      profile={profileQuery.data}
      tokenProvider={getToken}
    />
  );
}

function ProfileEditor({
  profile,
  tokenProvider,
}: {
  profile: Profile;
  tokenProvider: () => Promise<string | null>;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  return (
    <div className="mx-auto w-full max-w-5xl px-4 py-8 sm:px-6 sm:py-12 lg:px-8">
      <ProfileOverview
        profile={profile}
        picture={<ProfilePictureSettings profile={profile} tokenProvider={tokenProvider} />}
        identity={
          <>
            <ProfileInlineField
              field="displayName"
              profile={profile}
              tokenProvider={tokenProvider}
            />
            <div className="mt-1">
              <ProfileInlineField field="handle" profile={profile} tokenProvider={tokenProvider} />
            </div>
          </>
        }
        details={<ProfileAliasSettings profile={profile} tokenProvider={tokenProvider} />}
        biography={
          <ProfileInlineField
            field="biographyMarkdown"
            profile={profile}
            tokenProvider={tokenProvider}
          />
        }
        actions={
          <ProfileDialog
            open={previewOpen}
            onOpenChange={setPreviewOpen}
            title="Profile preview"
            description="Your saved profile as other people see it."
            className="max-w-4xl"
            trigger={
              <Button type="button" variant="outline" size="sm" className="bg-background/90">
                <Eye className="size-4" />
                View profile
              </Button>
            }
          >
            <ProfileOverview
              profile={profile}
              picture={<ProfilePicture profile={profile} />}
              biography={<ProfileBiography profile={profile} />}
            />
            <div className="mt-5 flex justify-end">
              <Button asChild variant="outline">
                <routerDependencies.Link
                  to="/profiles/id/$profileId"
                  params={{ profileId: profile.id }}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open your profile
                  <ArrowUpRight className="size-4" />
                </routerDependencies.Link>
              </Button>
            </div>
          </ProfileDialog>
        }
      />
    </div>
  );
}
