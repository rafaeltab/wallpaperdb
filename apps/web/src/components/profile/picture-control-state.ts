import type { PictureEditorSnapshot } from '@/features/picture-editor';

export function pictureControlState({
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

export function selectedPictureCrop(selection: PictureEditorSnapshot<File, Blob>['selection']) {
  return selection?.source && selection.crop && selection.previewUrl
    ? { source: selection.source, crop: selection.crop, previewUrl: selection.previewUrl }
    : undefined;
}

function pictureStage(hasCrop: boolean, processing: boolean, saving: boolean): number {
  return saving || (hasCrop && processing) ? 3 : hasCrop ? 2 : 1;
}
