import { pictureSelection } from '@/features/profile-management';
import type {
  PictureCommand,
  PictureCrop,
  PictureEditorDependencies,
  PictureEditorProfile,
  PictureEditorSnapshot,
  PictureEncodingPolicy,
  PictureFile,
  PictureSelection,
} from './contract';
import { initialPictureCrop } from './crop';
import { pictureRefusal } from './refusal';

export function createPictureEditor<Input extends PictureFile, Bytes>(
  profile: PictureEditorProfile,
  dependencies: PictureEditorDependencies<Input, Bytes>
) {
  let active = false;
  let session = 0;
  let owner: object | undefined;
  type Operation = ReturnType<PictureEditorDependencies<Input, Bytes>['createOperation']>;
  let operation: Operation | null = null;
  let recognition: Operation | null = null;
  let saving: Operation | null = null;
  let state: PictureEditorSnapshot<Input, Bytes> = {
    open: false,
    removeVersion: null,
    selection: null,
    processing: false,
    saveCancellable: false,
    error: null,
    refusal: null,
    recovery: null,
  };
  const listeners = new Set<() => void>();
  function update(patch: Partial<PictureEditorSnapshot<Input, Bytes>>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }
  function cancelProcessing() {
    recognition?.abort();
    recognition = null;
    operation?.abort();
    operation = null;
    update({ processing: false });
  }
  function endSaving() {
    saving = null;
    update({ saveCancellable: false });
  }
  function clear() {
    cancelProcessing();
    state.selection?.source?.dispose();
    if (state.selection?.previewUrl) dependencies.previews.release(state.selection.previewUrl);
    update({ selection: null, error: null, refusal: null });
  }
  function close() {
    session++;
    // A save already in progress outlives its editor.
    endSaving();
    clear();
    update({ open: false, recovery: null, removeVersion: null });
  }
  const current = (originatingSession: number) =>
    active &&
    state.open &&
    session === originatingSession &&
    owner === dependencies.ownership.getIdentity();
  async function refresh(originatingSession = session) {
    if (!current(originatingSession) || dependencies.availability.isBusy()) return;
    try {
      const updated = await dependencies.refresh();
      if (!current(originatingSession)) return;
      if (state.selection) {
        const asset = await updated.asset;
        if (!current(originatingSession)) return;
        if (state.selection)
          update({
            selection: { ...state.selection, expectedVersion: updated.version, asset },
          });
      }
      update({
        recovery: 'review',
        error: 'Your Profile changed elsewhere. Review the latest saved picture before retrying.',
      });
    } catch {
      if (current(originatingSession))
        update({
          error:
            'Your Profile changed elsewhere. Unable to refresh your saved Profile. Retry the refresh before saving.',
        });
    }
  }
  async function save(command: PictureCommand<Bytes>, originatingSession: number) {
    const controller = dependencies.createOperation();
    saving = controller;
    update({ saveCancellable: command.action === 'upload' });
    const committed = () => {
      if (saving === controller) endSaving();
    };
    const result = await dependencies.save(command, {
      signal: controller.signal,
      onCommit: committed,
    });
    committed();
    if (!current(originatingSession)) return;
    if ('cancelled' in result) return;
    if (result.success) {
      close();
      dependencies.notify(
        command.action === 'remove' ? 'Generated avatar selected' : 'Profile picture saved'
      );
    } else if (result.error.versionConflict) {
      if (state.selection) update({ selection: { ...state.selection, expectedVersion: null } });
      update({
        recovery: 'required',
        error: 'Your Profile changed elsewhere. Refreshing your saved Profile…',
      });
      await refresh(originatingSession);
    } else update({ error: result.error.message });
  }
  async function decode(selected: PictureSelection<Input, Bytes>, controller: Operation) {
    const source = await dependencies.openSource(selected.file, controller.signal, profile.limits);
    if (controller.signal.aborted || state.selection !== selected) {
      source.dispose();
      return null;
    }
    const decoded = {
      ...selected,
      source,
      crop: initialPictureCrop(source),
      previewUrl: dependencies.previews.create(source.preview),
    };
    update({ selection: decoded });
    return decoded;
  }
  /** Leaves a framed edit alone until the file is known to replace it. */
  async function admits(file: Input): Promise<boolean> {
    const originatingSession = session;
    const framed = Boolean(state.selection?.source);
    recognition?.abort();
    const controller = dependencies.createOperation();
    if (framed) update({ refusal: null });
    else {
      clear();
      operation = controller;
      update({ processing: true });
    }
    recognition = controller;
    let refusal: string | null;
    try {
      refusal = pictureRefusal(await dependencies.recognize(file, controller.signal));
    } catch {
      refusal = 'Unable to read this picture. Choose it again.';
    }
    if (controller.signal.aborted || !current(originatingSession)) return false;
    recognition = null;
    if (operation === controller) {
      operation = null;
      update({ processing: false });
    }
    if (framed && !refusal && dependencies.availability.isBusy())
      refusal = 'Your Profile is busy. Choose the picture again after the current change finishes.';
    update({ refusal });
    return !refusal;
  }
  async function openSelection(file: Input) {
    const selected: PictureSelection<Input, Bytes> = {
      file,
      expectedVersion: state.recovery === 'required' ? null : profile.version,
      asset: profile.asset,
      source: null,
      crop: null,
      previewUrl: null,
    };
    const controller = dependencies.createOperation();
    operation = controller;
    update({ selection: selected, processing: true });
    try {
      await decode(selected, controller);
    } catch (cause) {
      if (!controller.signal.aborted && state.selection === selected)
        update({
          error:
            cause instanceof Error ? cause.message : 'Unable to decode this picture. Try again.',
        });
    } finally {
      if (operation === controller) {
        operation = null;
        update({ processing: false });
      }
    }
  }
  function applyAdmission(policy: PictureEncodingPolicy | undefined) {
    if (
      !current(session) ||
      !policy ||
      dependencies.availability.isBusy() ||
      operation ||
      state.recovery === 'required' ||
      !state.selection ||
      state.selection.expectedVersion === null
    )
      return;
    return { selected: state.selection, policy, originatingSession: session };
  }

  function hasProcessableCrop(
    selected: PictureSelection<Input, Bytes>
  ): selected is PictureSelection<Input, Bytes> & {
    source: NonNullable<PictureSelection<Input, Bytes>['source']>;
    crop: PictureCrop;
    expectedVersion: number;
  } {
    return Boolean(selected.source && selected.crop && selected.expectedVersion !== null);
  }

  function releaseForUpload(
    selected: PictureSelection<Input, Bytes>,
    signal: AbortSignal,
    originatingSession: number
  ): boolean {
    if (signal.aborted || state.selection !== selected || !current(originatingSession))
      return false;
    if (dependencies.availability.isBusy())
      throw new Error(
        'Your Profile is busy. Apply the picture again after the current change finishes.'
      );
    operation = null;
    update({ processing: false });
    return true;
  }

  function reportProcessingError(
    cause: unknown,
    selected: PictureSelection<Input, Bytes>,
    signal: AbortSignal
  ): void {
    if (!signal.aborted && state.selection === selected)
      update({
        error:
          cause instanceof Error ? cause.message : 'Unable to process this picture. Try again.',
      });
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    activate() {
      active = true;
      const unsubscribe = dependencies.ownership.subscribe(() => {
        if (state.open && owner !== dependencies.ownership.getIdentity()) close();
      });
      return () => {
        unsubscribe();
        active = false;
        close();
      };
    },
    receiveProfile(next: PictureEditorProfile) {
      profile = next;
    },
    open() {
      if (active) {
        close();
        owner = dependencies.ownership.getIdentity();
        update({ open: true });
      }
    },
    close,
    cancel() {
      cancelProcessing();
      saving?.abort();
      endSaving();
    },
    returnToSelection() {
      if (!current(session) || operation || dependencies.availability.isBusy()) return false;
      clear();
      return true;
    },
    requestRemoval() {
      if (
        current(session) &&
        !operation &&
        !dependencies.availability.isBusy() &&
        state.recovery !== 'required'
      )
        update({ removeVersion: profile.version });
    },
    cancelRemoval() {
      update({ removeVersion: null });
    },
    async confirmRemoval() {
      if (
        !current(session) ||
        operation ||
        dependencies.availability.isBusy() ||
        state.recovery === 'required' ||
        state.removeVersion === null
      )
        return;
      const expectedVersion = state.removeVersion;
      update({ removeVersion: null });
      await save({ action: 'remove', expectedVersion }, session);
    },
    refresh: () => refresh(),
    async apply(policy?: PictureEncodingPolicy) {
      const admission = applyAdmission(policy);
      if (!admission) return;
      let { selected } = admission;
      const { policy: encodingPolicy, originatingSession } = admission;
      // Applying the edit withdraws a file that was about to replace it.
      recognition?.abort();
      recognition = null;
      const controller = dependencies.createOperation();
      operation = controller;
      update({ processing: true, error: null, refusal: null });
      try {
        if (!selected.source) {
          const decoded = await decode(selected, controller);
          if (!decoded) return;
          selected = decoded;
        }
        if (!hasProcessableCrop(selected)) return;
        const blob = await selected.source.process(
          selected.crop,
          encodingPolicy,
          controller.signal
        );
        if (!releaseForUpload(selected, controller.signal, originatingSession)) return;
        await save(
          {
            action: 'upload',
            picture: blob,
            expectedVersion: selected.expectedVersion,
            asset: selected.asset,
          },
          originatingSession
        );
      } catch (cause) {
        reportProcessingError(cause, selected, controller.signal);
      } finally {
        if (operation === controller) {
          operation = null;
          update({ processing: false });
        }
      }
    },
    setCrop(crop: PictureCrop) {
      if (state.selection) update({ selection: { ...state.selection, crop } });
    },
    async select(
      file: Input | undefined,
      policy?: PictureEncodingPolicy & { acceptedSourceFormats: string[] }
    ) {
      if (!current(session) || !policy || dependencies.availability.isBusy()) return;
      if (file && !(await admits(file))) return;
      clear();
      const result = pictureSelection(file, policy.acceptedSourceFormats);
      update({ error: result.error });
      if (!result.selected) return;
      await openSelection(result.selected);
    },
  };
}
