import { ArrowLeft, Pencil, Upload } from 'lucide-react';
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
import type { PictureCrop, PicturePolicy } from '@/features/picture-editor';
import { usePictureEditor } from '@/features/picture-editor/adapters/react';
import { ProfilePictureCrop } from '@/components/profile/profile-picture-crop';
import { ProfileActionButton } from '@/components/profile/profile-action-button';
import { ProfileDialog } from '@/components/profile/profile-dialog';
import {
  pictureControlState,
  type selectedPictureCrop,
} from '@/components/profile/picture-control-state';
import { PictureFeedback } from '@/components/profile/picture-feedback';
import { ProfilePicture } from '@/components/profile/profile-picture';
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
import type { Profile } from '@/lib/api/user';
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
  const {
    editor,
    state,
    policy,
    policyReady,
    policyFailed,
    policyLoading,
    reloadPolicy,
    refreshing,
    writing,
    saving,
  } = usePictureEditor(profile, tokenProvider);
  const { open, error: feedback, refusal, recovery, processing, removeVersion } = state;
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
              policyError={policyFailed}
              onSelect={selectPicture}
              onCropChange={editor.setCrop}
            />
            <PictureFeedback
              profile={profile}
              importing={importing}
              processing={processing}
              saving={saving}
              saveCancellable={state.saveCancellable}
              feedback={feedback}
              refusal={refusal}
              recovery={recovery}
              initialRetry={initialRetry}
              policyError={policyFailed}
              policyRetryDisabled={refreshing || writing || policyLoading}
              pictureRetryDisabled={pictureRetryDisabled}
              refreshDisabled={controlsBusy}
              refreshing={refreshing}
              onCancel={editor.cancel}
              onRetryPolicy={reloadPolicy}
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

function formatNames({ acceptedSourceFormats, temporaryInput }: PicturePolicy): string[] {
  const name = (format: string) =>
    format === 'image/webp' ? 'WebP' : format.replace('image/', '').toUpperCase();
  return [
    ...acceptedSourceFormats.map(name),
    ...temporaryInput.formats.map((format) => `HDR ${name(format)}`),
  ];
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
        accept={
          policy &&
          [...new Set([...policy.acceptedSourceFormats, ...policy.temporaryInput.formats])].join(
            ','
          )
        }
        disabled={pickerDisabled}
        onChange={(event) => {
          onSelect(event.target.files?.[0]);
          event.target.value = '';
        }}
      />
      {crop && 'original' in crop.source && (
        <p className="text-sm text-muted-foreground">
          This is an HDR picture. Its brightness can look different here than after saving.
        </p>
      )}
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
          formats={policyReady ? policy && formatNames(policy) : undefined}
          policyError={policyError}
          onChoose={() => inputRef.current?.click()}
        />
      )}
    </>
  );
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
          ? new Intl.ListFormat('en-GB', { type: 'disjunction', style: 'short' }).format(formats)
          : policyError
            ? 'Picture rules unavailable'
            : 'Loading picture rules…'}
      </p>
    </fieldset>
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
