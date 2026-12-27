import { LoaderCircle, X } from 'lucide-react';
import { ProfilePicture } from '@/components/profile/profile-picture';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import type { PictureEditorSnapshot } from '@/features/picture-editor';
import type { Profile } from '@/lib/api/user';

/** An open edit can fill the dialog and leave its messages below the visible part. */
function reveal(message: HTMLElement | null) {
  message?.scrollIntoView?.({ block: 'nearest' });
}

export function PictureFeedback({
  profile,
  importing,
  processing,
  saving,
  saveCancellable,
  feedback,
  refusal,
  recovery,
  initialRetry,
  policyError,
  policyRetryDisabled,
  pictureRetryDisabled,
  refreshDisabled,
  refreshing,
  onCancel,
  onRetryPolicy,
  onRetryPicture,
  onRefresh,
}: {
  profile: Profile;
  importing: boolean;
  processing: boolean;
  saving: boolean;
  saveCancellable: boolean;
  feedback: PictureEditorSnapshot<File, Blob>['error'];
  refusal: PictureEditorSnapshot<File, Blob>['refusal'];
  recovery: PictureEditorSnapshot<File, Blob>['recovery'];
  initialRetry: boolean;
  policyError: boolean;
  policyRetryDisabled: boolean;
  pictureRetryDisabled: boolean;
  refreshDisabled: boolean;
  refreshing: boolean;
  onCancel: () => void;
  onRetryPolicy: () => void;
  onRetryPicture: () => void;
  onRefresh: () => void;
}) {
  const hasEditAlert = Boolean(feedback || recovery || initialRetry);
  if (!(importing || processing || saving || policyError || refusal || hasEditAlert)) return null;
  return (
    <fieldset aria-label="Picture feedback" className="min-w-0 space-y-3">
      <PictureWorkStatus
        profile={profile}
        importing={importing}
        processing={processing}
        saving={saving}
        saveCancellable={saveCancellable}
        onCancel={onCancel}
      />
      {policyError && (
        <Alert variant="destructive" className="min-w-0">
          <AlertDescription>
            Unable to load picture rules. Try again before uploading.
          </AlertDescription>
          <Button
            type="button"
            variant="outline"
            className="mt-2 w-fit max-w-full whitespace-normal"
            disabled={policyRetryDisabled}
            onClick={onRetryPolicy}
          >
            Retry picture rules
          </Button>
        </Alert>
      )}
      {refusal && (
        <Alert ref={reveal} variant="destructive" className="min-w-0">
          <AlertDescription>{refusal}</AlertDescription>
        </Alert>
      )}
      {hasEditAlert && (
        <PictureEditAlert
          profile={profile}
          feedback={feedback}
          recovery={recovery}
          initialRetry={initialRetry}
          pictureRetryDisabled={pictureRetryDisabled}
          refreshDisabled={refreshDisabled}
          refreshing={refreshing}
          onRetryPicture={onRetryPicture}
          onRefresh={onRefresh}
        />
      )}
    </fieldset>
  );
}

function PictureWorkStatus({
  profile,
  importing,
  processing,
  saving,
  saveCancellable,
  onCancel,
}: {
  profile: Profile;
  importing: boolean;
  processing: boolean;
  saving: boolean;
  saveCancellable: boolean;
  onCancel: () => void;
}) {
  return (
    <>
      {importing && (
        <p className="text-sm text-muted-foreground">
          {profile.pictureImportStatus === 'retrying'
            ? 'Your account picture import is retrying. You can upload a picture or choose your generated avatar now.'
            : 'Importing your account picture. You can keep editing your Profile while it loads.'}
        </p>
      )}
      {(processing || saving) && (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <LoaderCircle
            className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
          <output className="min-w-0 flex-1">
            {processing ? 'Processing picture…' : 'Saving picture…'}
          </output>
          {(processing || saveCancellable) && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={processing ? 'Cancel picture processing' : 'Cancel saving picture'}
              onClick={onCancel}
            >
              <X className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
    </>
  );
}

function PictureEditAlert({
  profile,
  feedback,
  recovery,
  initialRetry,
  pictureRetryDisabled,
  refreshDisabled,
  refreshing,
  onRetryPicture,
  onRefresh,
}: {
  profile: Profile;
  feedback: PictureEditorSnapshot<File, Blob>['error'];
  recovery: PictureEditorSnapshot<File, Blob>['recovery'];
  initialRetry: boolean;
  pictureRetryDisabled: boolean;
  refreshDisabled: boolean;
  refreshing: boolean;
  onRetryPicture: () => void;
  onRefresh: () => void;
}) {
  return (
    <Alert variant="destructive" className="min-w-0">
      <div className="flex min-w-0 items-center gap-3">
        <AlertDescription className="min-w-0 flex-1 break-words text-destructive/90">
          {feedback ??
            (recovery === 'required'
              ? 'Your Profile changed elsewhere. Refresh your saved Profile before retrying.'
              : recovery === 'review'
                ? 'Your Profile changed elsewhere. Review the latest saved picture before retrying.'
                : 'Picture processing cancelled. Choose a picture or retry.')}
        </AlertDescription>
        {initialRetry && (
          <Button
            type="button"
            variant="outline"
            className="shrink-0"
            disabled={pictureRetryDisabled}
            onClick={onRetryPicture}
          >
            Retry
          </Button>
        )}
      </div>
      {recovery === 'required' && (
        <Button
          type="button"
          variant="outline"
          className="mt-2 w-fit max-w-full whitespace-normal"
          disabled={refreshDisabled}
          onClick={onRefresh}
        >
          {refreshing ? 'Refreshing saved Profile…' : 'Retry Profile refresh'}
        </Button>
      )}
      {recovery === 'review' && (
        <fieldset aria-label="Latest saved picture" className="mt-3 space-y-2">
          <legend className="text-sm">Latest saved picture</legend>
          <ProfilePicture profile={profile} />
        </fieldset>
      )}
    </Alert>
  );
}
