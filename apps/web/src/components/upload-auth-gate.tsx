import { clerkDependencies } from '#src/dependencies/clerk.js';
import { routerDependencies } from '#src/dependencies/router.js';

import { Upload } from 'lucide-react';
import { Button } from '#src/components/ui/button.js';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '#src/components/ui/card.js';

export function UploadAuthGate({ children }: { children: React.ReactNode }) {
  const { isSignedIn, isLoaded } = clerkDependencies.useAuth();

  if (!isLoaded) {
    return null;
  }

  if (!isSignedIn) {
    return (
      <div data-testid="upload-auth-gate" className="max-w-2xl mx-auto px-4 py-8">
        <Card>
          <CardHeader className="text-center">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
              <Upload className="h-6 w-6 text-primary" />
            </div>
            <CardTitle className="text-2xl">Sign in to upload wallpapers</CardTitle>
            <CardDescription>
              You need to be signed in to upload wallpapers to your collection.
            </CardDescription>
          </CardHeader>
          <CardContent className="flex justify-center">
            <Button asChild size="lg">
              <routerDependencies.Link
                to="/sign-in"
                search={{ redirect: '/upload' }}
                data-testid="upload-auth-gate-sign-in-link"
              >
                Sign in to upload
              </routerDependencies.Link>
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  return <>{children}</>;
}

export const uploadAuthGateDependencies = { UploadAuthGate };
