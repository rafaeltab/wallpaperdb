import type {
  EditedPicture,
  PictureCommand,
  PictureCrop,
  PictureEditorDependencies,
  PictureEditorProfile,
  PictureEditorSnapshot,
  PictureEncodingPolicy,
  PictureFile,
  PictureOpenResult,
  PicturePolicy,
  PictureSelection,
  PictureSource,
} from './contract';
import { initialPictureCrop, pictureCropRegion } from './crop';

export function createPictureEditor<Input extends PictureFile, Bytes>(
  profile: PictureEditorProfile,
  dependencies: PictureEditorDependencies<Input, Bytes>
) {
  let active = false;
  let session = 0;
  let owner: object | undefined;
  type Operation = ReturnType<PictureEditorDependencies<Input, Bytes>['createOperation']>;
  let operation: Operation | null = null;
  let opening: Operation | null = null;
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
    opening?.abort();
    opening = null;
    operation?.abort();
    operation = null;
    update({ processing: false });
  }
  function endSaving() {
    saving = null;
    update({ saveCancellable: false });
  }
  function releaseSelection() {
    state.selection?.source?.dispose();
    if (state.selection?.previewUrl) dependencies.previews.release(state.selection.previewUrl);
  }
  function clear() {
    cancelProcessing();
    releaseSelection();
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
  function startOpening(framed: boolean): Operation {
    opening?.abort();
    const controller = dependencies.createOperation();
    if (framed) update({ refusal: null });
    else {
      clear();
      operation = controller;
      update({ processing: true });
    }
    opening = controller;
    return controller;
  }
  function finishOpening(controller: Operation) {
    opening = null;
    if (operation === controller) {
      operation = null;
      update({ processing: false });
    }
  }
  const selection = (file: Input): PictureSelection<Input, Bytes> => ({
    file,
    expectedVersion: state.recovery === 'required' ? null : profile.version,
    asset: profile.asset,
    source: null,
    crop: null,
    previewUrl: null,
  });
  function frame(selected: PictureSelection<Input, Bytes>, source: PictureSource<Bytes>) {
    const framed = {
      ...selected,
      source,
      crop: initialPictureCrop(source),
      previewUrl: dependencies.previews.create(source.preview),
    };
    update({ selection: framed });
    return framed;
  }
  async function reopen(
    selected: PictureSelection<Input, Bytes>,
    policy: PicturePolicy,
    controller: Operation
  ) {
    const result = await dependencies.openPicture(
      selected.file,
      policy,
      profile.limits,
      controller.signal
    );
    if (controller.signal.aborted || state.selection !== selected) {
      if (result.ok) result.source.dispose();
      return null;
    }
    if (!result.ok) {
      if ('refusal' in result) update({ selection: null, refusal: result.refusal });
      else if (result.retryable) update({ error: result.error });
      else update({ selection: null, error: result.error });
      return null;
    }
    return frame(selected, result.source);
  }
  function applyAdmission(policy: PicturePolicy | undefined) {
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
  async function edited(
    source: PictureSource<Bytes>,
    crop: PictureCrop,
    policy: PictureEncodingPolicy,
    signal: AbortSignal
  ): Promise<EditedPicture<Bytes>> {
    return 'original' in source
      ? { picture: source.original, region: pictureCropRegion(crop, source) }
      : { picture: await source.process(crop, policy, signal) };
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
  function reportOpenFailure(
    cause: unknown,
    framed: boolean,
    localPending: PictureSelection<Input, Bytes> | null,
    file: Input
  ) {
    const message =
      (cause instanceof Error && cause.message) || 'Unable to open this picture. Choose it again.';
    if (framed && !localPending) update({ refusal: message });
    else update({ selection: localPending ?? selection(file), error: message });
  }
  function beginLocalDecode(
    controller: Operation,
    originatingSession: number,
    framed: boolean,
    file: Input,
    getPending: () => PictureSelection<Input, Bytes> | null,
    setPending: (next: PictureSelection<Input, Bytes>) => void
  ) {
    if (getPending() || controller.signal.aborted || !current(originatingSession)) return;
    if (framed && dependencies.availability.isBusy()) {
      controller.abort();
      finishOpening(controller);
      update({
        refusal:
          'Your Profile is busy. Choose the picture again after the current change finishes.',
      });
      return;
    }
    const pending = selection(file);
    setPending(pending);
    if (framed) {
      if (operation && operation !== controller) operation.abort();
      releaseSelection();
      operation = controller;
      update({ selection: pending, processing: true, error: null, refusal: null });
    } else update({ selection: pending });
  }
  function settleLocalError(
    result: Extract<PictureOpenResult<Bytes>, { readonly error: string }>,
    file: Input,
    localPending: PictureSelection<Input, Bytes> | null
  ) {
    if (!localPending) clear();
    update({
      selection: result.retryable ? (localPending ?? selection(file)) : null,
      error: result.error,
      refusal: null,
    });
  }
  function settleOpen(
    result: PictureOpenResult<Bytes>,
    framed: boolean,
    file: Input,
    localPending: PictureSelection<Input, Bytes> | null
  ) {
    if (!result.ok && 'refusal' in result) {
      update({ refusal: result.refusal });
      return;
    }
    if (framed && !localPending && dependencies.availability.isBusy()) {
      if (result.ok) result.source.dispose();
      update({
        refusal:
          'Your Profile is busy. Choose the picture again after the current change finishes.',
      });
      return;
    }
    if (!result.ok) {
      settleLocalError(result, file, localPending);
      return;
    }
    if (!localPending) clear();
    frame(localPending ?? selection(file), result.source);
  }

  async function openSelected(
    file: Input,
    policy: PicturePolicy,
    originatingSession: number,
    framed: boolean
  ) {
    const controller = startOpening(framed);
    let localPending: PictureSelection<Input, Bytes> | null = null;
    const stale = () =>
      controller.signal.aborted ||
      !current(originatingSession) ||
      Boolean(localPending && state.selection !== localPending);
    let result: PictureOpenResult<Bytes>;
    try {
      result = await dependencies.openPicture(file, policy, profile.limits, controller.signal, () =>
        beginLocalDecode(
          controller,
          originatingSession,
          framed,
          file,
          () => localPending,
          (next) => {
            localPending = next;
          }
        )
      );
    } catch (cause) {
      if (stale()) return;
      finishOpening(controller);
      reportOpenFailure(cause, framed, localPending, file);
      return;
    }
    if (stale()) {
      if (result.ok) result.source.dispose();
      return;
    }
    finishOpening(controller);
    settleOpen(result, framed, file, localPending);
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
    async apply(policy?: PicturePolicy) {
      const admission = applyAdmission(policy);
      if (!admission) return;
      let { selected } = admission;
      const { policy: activePolicy, originatingSession } = admission;
      // Applying the edit withdraws a file that was about to replace it.
      opening?.abort();
      opening = null;
      const controller = dependencies.createOperation();
      operation = controller;
      update({ processing: true, error: null, refusal: null });
      try {
        if (!selected.source) {
          const decoded = await reopen(selected, activePolicy, controller);
          if (!decoded) return;
          selected = decoded;
        }
        if (!hasProcessableCrop(selected)) return;
        const picture = await edited(
          selected.source,
          selected.crop,
          activePolicy,
          controller.signal
        );
        if (!releaseForUpload(selected, controller.signal, originatingSession)) return;
        await save(
          {
            action: 'upload',
            ...picture,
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
    async select(file: Input | undefined, policy?: PicturePolicy) {
      if (!current(session) || !policy || dependencies.availability.isBusy()) return;
      if (!file) {
        clear();
        return;
      }
      await openSelected(file, policy, session, Boolean(state.selection?.source));
    },
  };
}
