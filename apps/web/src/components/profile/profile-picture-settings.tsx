import { ArrowLeft, LoaderCircle, Pencil, Upload, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type MouseEventHandler,
  type Ref,
  type RefObject,
} from 'react';
import type { PictureCrop, PictureEditorSnapshot } from '@/features/picture-editor';
import { usePictureEditor } from '@/features/picture-editor/adapters/react';
import { ProfilePictureCrop } from '@/components/profile/profile-picture-crop';
import { ProfileActionButton } from '@/components/profile/profile-action-button';
import { ProfileDialog } from '@/components/profile/profile-dialog';
import { ProfilePicture } from '@/components/profile/profile-picture';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import type { PicturePolicy, Profile } from '@/lib/api/user';
import { cn } from '@/lib/utils';

export function ProfilePictureSettings({
  profile,
  tokenProvider,
}: {
  profile: Profile;
  tokenProvider: () => Promise<string | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const dialogContent = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLButtonElement>(null);
  const focusPicker = useRef(false);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const removeOpener = useRef<HTMLButtonElement>(null);
  const { editor, state, policyQuery, policy, policyReady, refreshing, writing, saving } =
    usePictureEditor(profile, tokenProvider);
  const { open, error: feedback, recovery, processing, removeVersion } = state;
  const { crop, hasCrop, pickerDisabled, controlsBusy, recoveryRequired, initialRetry, stage } =
    pictureControlState({ state, refreshing, writing, saving, policyReady });
  const showPicker = !hasCrop;
  const resetDisabled = controlsBusy || recoveryRequired;
  const pictureRetryDisabled = pickerDisabled || recoveryRequired;
  const clearDrag = useCallback(() => {
    dragDepth.current = 0;
    setDragging(false);
  }, []);
  useEffect(() => {
    if (!open) clearDrag();
    if (showPicker && focusPicker.current) {
      picker.current?.focus();
      focusPicker.current = false;
    }
  }, [open, showPicker, clearDrag]);
  const importing =
    profile.pictureImportStatus === 'pending' || profile.pictureImportStatus === 'retrying';
  function selectPicture(picture: File | undefined) {
    clearDrag();
    void editor.select(picture, policyReady ? policy : undefined);
  }

  const pastePicture = useEffectEvent((event: ClipboardEvent) => {
    const item = Array.from(event.clipboardData?.items ?? []).find(
      (item) => item.kind === 'file' && item.type.startsWith('image/')
    );
    const picture = item?.getAsFile();
    if (!picture) return;
    event.preventDefault();
    selectPicture(picture);
  });
  useEffect(() => {
    if (!open) return;
    document.addEventListener('paste', pastePicture);
    return () => document.removeEventListener('paste', pastePicture);
  }, [open]);

  return (
    <div className="relative w-fit shrink-0">
      <ProfilePicture profile={profile} />
      <ProfileDialog
        ref={dialogContent}
        open={open}
        onOpenChange={(next) => {
          clearDrag();
          if (next) editor.open();
          else editor.close();
        }}
        title="Profile picture"
        busy={writing}
        onDragEnter={(event) => {
          if (!Array.from(event.dataTransfer.types).includes('Files')) return;
          event.preventDefault();
          dragDepth.current++;
          setDragging(true);
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDragOver={(event) => {
          if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => {
          event.preventDefault();
          clearDrag();
          const picture = event.dataTransfer.files[0];
          if (picture) selectPicture(picture);
        }}
        trigger={
          <ProfileActionButton
            label="Edit profile picture"
            className="absolute right-1 bottom-1"
            buttonClassName="rounded-full border-4 border-card bg-background shadow-sm hover:bg-background dark:hover:bg-background"
          >
            <Pencil className="size-3.5" />
          </ProfileActionButton>
        }
      >
        <div className="space-y-4">
          <ol
            aria-label="Picture editing progress"
            className="flex flex-wrap gap-4 border-b pb-4 text-sm"
          >
            {['Choose', 'Frame', 'Save'].map((label, index) => (
              <li
                key={label}
                aria-current={stage === index + 1 ? 'step' : undefined}
                className={cn(
                  'flex items-center gap-2 text-muted-foreground',
                  stage === index + 1 && 'font-medium text-foreground'
                )}
              >
                <span
                  className={cn(
                    'flex size-5.5 items-center justify-center rounded-full bg-muted text-xs',
                    stage === index + 1 && 'bg-primary text-primary-foreground'
                  )}
                >
                  {index + 1}
                </span>
                {label}
              </li>
            ))}
          </ol>
          <form
            className="flex flex-col gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void editor.apply(policyReady ? policy : undefined);
            }}
          >
            <PictureSourceControls
              inputRef={input}
              pickerRef={picker}
              crop={crop}
              showPicker={showPicker}
              policy={policy}
              policyReady={policyReady}
              pickerDisabled={pickerDisabled}
              processing={processing}
              writing={writing}
              dragging={dragging}
              policyError={policyQuery.isError}
              onSelect={selectPicture}
              onCropChange={editor.setCrop}
            />
            <PictureFeedback
              profile={profile}
              importing={importing}
              processing={processing}
              saving={saving}
              feedback={feedback}
              recovery={recovery}
              initialRetry={initialRetry}
              policyError={policyQuery.isError}
              policyRetryDisabled={refreshing || writing || policyQuery.isFetching}
              pictureRetryDisabled={pictureRetryDisabled}
              refreshDisabled={controlsBusy}
              refreshing={refreshing}
              onCancel={editor.cancel}
              onRetryPolicy={() => void policyQuery.refetch()}
              onRetryPicture={() => void editor.apply(policyReady ? policy : undefined)}
              onRefresh={() => void editor.refresh()}
            />
            <PictureActions
              showReset={Boolean(profile.pictureAssetId || importing)}
              resetDisabled={resetDisabled}
              hasCrop={hasCrop}
              backDisabled={controlsBusy}
              cancelDisabled={writing}
              applyDisabled={!hasCrop || controlsBusy || pictureRetryDisabled}
              saving={saving}
              retry={Boolean(hasCrop && (feedback || recovery))}
              onReset={(event) => {
                removeOpener.current = event.currentTarget;
                editor.requestRemoval();
              }}
              onBack={() => {
                if (editor.returnToSelection()) focusPicker.current = true;
              }}
              onCancel={editor.close}
            />
          </form>
          <AlertDialog
            open={removeVersion !== null}
            onOpenChange={(next) => {
              if (!next) editor.cancelRemoval();
            }}
          >
            <AlertDialogContent
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (!open) return;
                const opener = removeOpener.current;
                if (opener?.isConnected && !opener.disabled) opener.focus();
                else dialogContent.current?.focus();
              }}
            >
              <AlertDialogHeader>
                <AlertDialogTitle>Use a generated avatar?</AlertDialogTitle>
                <AlertDialogDescription>
                  Use your generated avatar and stop any pending picture import. A removed picture
                  stops being publicly available as services update.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  disabled={resetDisabled}
                  onClick={() => void editor.confirmRemoval()}
                >
                  Use generated avatar
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      </ProfileDialog>
    </div>
  );
}

function PictureSourceControls({
  inputRef,
  pickerRef,
  crop,
  showPicker,
  policy,
  policyReady,
  pickerDisabled,
  processing,
  writing,
  dragging,
  policyError,
  onSelect,
  onCropChange,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  pickerRef: Ref<HTMLButtonElement>;
  crop: ReturnType<typeof selectedPictureCrop>;
  showPicker: boolean;
  policy: PicturePolicy | undefined;
  policyReady: boolean;
  pickerDisabled: boolean;
  processing: boolean;
  writing: boolean;
  dragging: boolean;
  policyError: boolean;
  onSelect: (file: File | undefined) => void;
  onCropChange: (crop: PictureCrop) => void;
}) {
  return (
    <>
      <label className="sr-only" htmlFor="profile-picture">
        Choose picture
      </label>
      <input
        ref={inputRef}
        id="profile-picture"
        type="file"
        className="sr-only"
        tabIndex={-1}
        aria-hidden={showPicker ? undefined : true}
        aria-describedby={showPicker ? 'picture-formats' : undefined}
        accept={policy?.acceptedSourceFormats.join(',')}
        disabled={pickerDisabled}
        onChange={(event) => {
          onSelect(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      {crop && (
        <ProfilePictureCrop
          {...crop}
          output={policy?.output}
          disabled={processing || writing}
          onChange={onCropChange}
        />
      )}
      {showPicker && (
        <PictureSourcePicker
          buttonRef={pickerRef}
          dragging={dragging}
          disabled={pickerDisabled}
          formats={policyReady ? policy?.acceptedSourceFormats : undefined}
          policyError={policyError}
          onChoose={() => inputRef.current?.click()}
        />
      )}
    </>
  );
}

function pictureControlState({
  state,
  refreshing,
  writing,
  saving,
  policyReady,
}: {
  state: PictureEditorSnapshot<File, Blob>;
  refreshing: boolean;
  writing: boolean;
  saving: boolean;
  policyReady: boolean;
}) {
  const { selection, processing, recovery } = state;
  const crop = selectedPictureCrop(selection);
  const hasCrop = Boolean(crop);
  return {
    crop,
    hasCrop,
    pickerDisabled: refreshing || writing || !policyReady,
    controlsBusy: refreshing || writing || processing,
    recoveryRequired: recovery === 'required',
    initialRetry: Boolean(selection && !hasCrop && !processing && !saving),
    stage: pictureStage(hasCrop, processing, saving),
  };
}

function selectedPictureCrop(selection: PictureEditorSnapshot<File, Blob>['selection']) {
  return selection?.source && selection.crop && selection.previewUrl
    ? { source: selection.source, crop: selection.crop, previewUrl: selection.previewUrl }
    : undefined;
}

function pictureStage(hasCrop: boolean, processing: boolean, saving: boolean): number {
  return saving || (hasCrop && processing) ? 3 : hasCrop ? 2 : 1;
}

function PictureSourcePicker({
  buttonRef,
  dragging,
  disabled,
  formats,
  policyError,
  onChoose,
}: {
  buttonRef: Ref<HTMLButtonElement>;
  dragging: boolean;
  disabled: boolean;
  formats: readonly string[] | undefined;
  policyError: boolean;
  onChoose: () => void;
}) {
  return (
    <fieldset
      aria-label="Picture source"
      className={cn(
        'flex min-h-58 w-full min-w-0 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-muted-foreground/30 bg-muted/30 px-4 py-6 text-center',
        dragging && 'border-primary bg-primary/10'
      )}
    >
      <Upload aria-hidden="true" className="size-7 text-muted-foreground" />
      <p className="font-medium">{dragging ? 'Drop to edit picture' : 'Drop an image here'}</p>
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        aria-describedby="picture-formats"
        disabled={disabled}
        onClick={onChoose}
      >
        Choose picture
      </Button>
      <p className="text-xs text-muted-foreground">Or paste an image from your clipboard</p>
      <p id="picture-formats" className="text-xs text-muted-foreground">
        {formats
          ? new Intl.ListFormat('en-GB', { type: 'disjunction', style: 'short' }).format(
              formats.map((format) =>
                format === 'image/webp' ? 'WebP' : format.replace('image/', '').toUpperCase()
              )
            )
          : policyError
            ? 'Picture rules unavailable'
            : 'Loading picture rules…'}
      </p>
    </fieldset>
  );
}

function PictureFeedback({
  profile,
  importing,
  processing,
  saving,
  feedback,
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
  feedback: PictureEditorSnapshot<File, Blob>['error'];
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
  if (!(importing || processing || saving || policyError || hasEditAlert)) return null;
  return (
    <fieldset aria-label="Picture feedback" className="min-w-0 space-y-3">
      <PictureWorkStatus
        profile={profile}
        importing={importing}
        processing={processing}
        saving={saving}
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
  onCancel,
}: {
  profile: Profile;
  importing: boolean;
  processing: boolean;
  saving: boolean;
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
          {processing && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label="Cancel picture processing"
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

function PictureActions({
  showReset,
  resetDisabled,
  hasCrop,
  backDisabled,
  cancelDisabled,
  applyDisabled,
  saving,
  retry,
  onReset,
  onBack,
  onCancel,
}: {
  showReset: boolean;
  resetDisabled: boolean;
  hasCrop: boolean;
  backDisabled: boolean;
  cancelDisabled: boolean;
  applyDisabled: boolean;
  saving: boolean;
  retry: boolean;
  onReset: MouseEventHandler<HTMLButtonElement>;
  onBack: () => void;
  onCancel: () => void;
}) {
  return (
    <fieldset aria-label="Picture actions" className="flex min-w-0 flex-wrap items-center gap-2">
      {showReset && (
        <Button type="button" variant="destructive" disabled={resetDisabled} onClick={onReset}>
          Reset
        </Button>
      )}
      <div className="ml-auto flex gap-2">
        {hasCrop ? (
          <Button type="button" variant="outline" disabled={backDisabled} onClick={onBack}>
            <ArrowLeft aria-hidden="true" className="size-4" />
            Back
          </Button>
        ) : (
          <Button type="button" variant="outline" disabled={cancelDisabled} onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button type="submit" aria-label={saving ? 'Apply' : undefined} disabled={applyDisabled}>
          {saving ? 'Saving picture…' : retry ? 'Retry' : 'Apply'}
        </Button>
      </div>
    </fieldset>
  );
}
