import {
  MAX_FILES_PER_BATCH,
  type QueuedFile,
  type UploadQueueDependencies,
  type UploadQueueSnapshot,
  type UploadQueueState,
  type UploadResult,
} from './contract';

const MAX_AUTOMATIC_RETRIES = 2;

interface Attempt {
  readonly id: string;
  cancel: () => void;
  hasStartedSending: () => boolean;
}

function initialState<TFile>(): UploadQueueState<TFile> {
  return { files: [], isProcessing: false, isPaused: false, isStopped: false, pausedUntil: null };
}

function snapshot<TFile>(state: UploadQueueState<TFile>): UploadQueueSnapshot<TFile> {
  const counts = {
    total: state.files.length,
    pending: 0,
    uploading: 0,
    confirming: 0,
    success: 0,
    failed: 0,
    duplicate: 0,
  };
  for (const file of state.files) counts[file.status]++;
  const completed = counts.success + counts.failed + counts.duplicate;
  return {
    state,
    counts,
    progress: counts.total === 0 ? 0 : Math.round((completed / counts.total) * 100),
  };
}

/** Seconds to pause when the response does not say how long. */
const DEFAULT_COOLDOWN = { rate_limit: 60, unavailable: 2 };

function retryDelay(retryAfter: number | undefined, fallback: number) {
  const seconds =
    retryAfter !== undefined && Number.isFinite(retryAfter) && retryAfter > 0
      ? retryAfter
      : fallback;
  return Math.min(seconds * 1000, 2_147_483_647);
}

export function createUploadQueue<TFile>(dependencies: UploadQueueDependencies<TFile>) {
  let state = initialState<TFile>();
  let current = snapshot(state);
  let nextId = 0;
  let enabled = false;
  const active = new Map<string, Attempt>();
  let cancelTimer: (() => void) | undefined;
  const interruptedIds = new Set<string>();
  let cooldownCharged = false;
  const automaticRetries = new Map<string, number>();
  const listeners = new Set<() => void>();

  function publish() {
    current = snapshot(state);
    for (const listener of listeners) listener();
  }

  function updateFile(id: string, change: Partial<QueuedFile<TFile>>) {
    state = {
      ...state,
      files: state.files.map((file) => (file.id === id ? { ...file, ...change } : file)),
    };
  }

  function clearTimer() {
    cancelTimer?.();
    cancelTimer = undefined;
  }

  function forgetInterruptedFiles() {
    interruptedIds.clear();
    cooldownCharged = false;
  }

  function retryInterruptedFiles() {
    for (const id of interruptedIds) updateFile(id, { error: undefined });
    forgetInterruptedFiles();
  }

  function resumeQueue() {
    clearTimer();
    const remaining = (state.pausedUntil ?? 0) - dependencies.clock.now();
    state = { ...state, isStopped: false, isPaused: remaining > 0 };
    if (remaining > 0) {
      if (enabled) cancelTimer = dependencies.clock.schedule(remaining, resumeQueue);
    } else {
      state = { ...state, pausedUntil: null };
      retryInterruptedFiles();
    }
    publish();
    processNext();
  }

  function pauseAndRetry(id: string, delayMs: number) {
    const retries = automaticRetries.get(id) ?? 0;
    // Files interrupted together share one cooldown. Only the first spends a retry, so a rate
    // limit smaller than the number of active files still lets the whole batch through.
    if (cooldownCharged) interruptedIds.add(id);
    else {
      cooldownCharged = true;
      if (retries < MAX_AUTOMATIC_RETRIES) {
        interruptedIds.add(id);
        automaticRetries.set(id, retries + 1);
      }
    }
    if (interruptedIds.has(id)) updateFile(id, { status: 'pending' });
    // The cooldown also protects later files when this file exhausts its retries.
    const now = dependencies.clock.now();
    const pausedUntil = Math.max(state.pausedUntil ?? 0, now + delayMs);
    const delay = pausedUntil - now;
    state = { ...state, isPaused: !state.isStopped, pausedUntil };
    clearTimer();
    if (enabled && !state.isStopped) cancelTimer = dependencies.clock.schedule(delay, resumeQueue);
  }

  function settle(id: string, result: UploadResult) {
    if (result.pending && result.response) {
      updateFile(id, { status: 'confirming', response: result.response, error: undefined });
    } else if (result.success && result.response) {
      automaticRetries.delete(id);
      updateFile(id, {
        status: result.isDuplicate ? 'duplicate' : 'success',
        response: result.response,
        error: undefined,
      });
    } else {
      const error = result.error ?? { type: 'server', message: 'Upload returned no result' };
      updateFile(id, { status: 'failed', error });
      if (error.type === 'rate_limit' || error.type === 'unavailable')
        pauseAndRetry(id, retryDelay(error.retryAfter, DEFAULT_COOLDOWN[error.type]));
    }
    state = { ...state, isProcessing: active.size > 0 };
    if (
      state.isStopped &&
      !state.files.some((file) => file.status === 'pending' || file.status === 'uploading')
    ) {
      state = initialState<TFile>();
      forgetInterruptedFiles();
      automaticRetries.clear();
    }
    publish();
    processNext();
  }

  async function upload(file: TFile, attempt: Attempt) {
    let result: UploadResult;
    try {
      const task = dependencies.upload(file);
      attempt.cancel = task.cancel;
      attempt.hasStartedSending = task.hasStartedSending;
      result = await task.result;
    } catch (error) {
      result = {
        success: false,
        isDuplicate: false,
        error: {
          type: 'network',
          message: error instanceof Error ? error.message : 'Unknown error',
        },
      };
    }
    // Cancelled requests may settle even when their transport ignores cancellation.
    if (active.get(attempt.id) !== attempt) return;
    active.delete(attempt.id);
    settle(attempt.id, result);
  }

  function processNext() {
    while (
      enabled &&
      !state.isPaused &&
      !state.isStopped &&
      active.size < dependencies.maxActiveUploads
    ) {
      const next = state.files.find((file) => file.status === 'pending');
      if (!next) return;
      const attempt: Attempt = {
        id: next.id,
        cancel: () => {},
        hasStartedSending: () => false,
      };
      active.set(next.id, attempt);
      updateFile(next.id, { status: 'uploading' });
      state = { ...state, isProcessing: true };
      publish();
      if (active.get(next.id) === attempt) void upload(next.file, attempt);
    }
  }

  function cancelAttempts(attempts: readonly Attempt[]) {
    for (const attempt of attempts) {
      active.delete(attempt.id);
      attempt.cancel();
    }
  }

  function returnToQueue(attempts: readonly Attempt[]) {
    cancelAttempts(attempts);
    for (const attempt of attempts) updateFile(attempt.id, { status: 'pending' });
    state = { ...state, isProcessing: active.size > 0 };
  }

  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    // Activation owns uploads and timers. Its cleanup is reversible for React StrictMode.
    activate() {
      enabled = true;
      if (state.isPaused && !state.isStopped) resumeQueue();
      else processNext();
      return () => {
        enabled = false;
        clearTimer();
        if (active.size > 0) {
          returnToQueue([...active.values()]);
          publish();
        }
      };
    },
    addFiles(files: TFile[]) {
      state = {
        ...state,
        files: [
          ...state.files,
          ...files
            .slice(0, MAX_FILES_PER_BATCH - state.files.length)
            .map((file) => ({ id: `file_${++nextId}`, file, status: 'pending' as const })),
        ],
      };
      publish();
      processNext();
    },
    clearCompleted(ids?: readonly string[]) {
      state = {
        ...state,
        files: state.files.filter(
          (file) =>
            (ids && !ids.includes(file.id)) ||
            (file.status !== 'success' && file.status !== 'duplicate')
        ),
      };
      if (!state.files.length) {
        clearTimer();
        forgetInterruptedFiles();
        state = initialState<TFile>();
      }
      publish();
    },
    resumeConfirming() {
      state = {
        ...state,
        files: state.files.map((file) =>
          file.status === 'confirming' ? { ...file, status: 'pending' } : file
        ),
      };
      publish();
      processNext();
    },
    retryFailed() {
      for (const file of state.files) {
        if (file.status === 'failed') automaticRetries.delete(file.id);
      }
      state = {
        ...state,
        files: state.files.map((file) =>
          file.status === 'failed' ? { ...file, status: 'pending', error: undefined } : file
        ),
      };
      publish();
      processNext();
    },
    cancelAll() {
      clearTimer();
      cancelAttempts([...active.values()]);
      forgetInterruptedFiles();
      automaticRetries.clear();
      state = initialState<TFile>();
      publish();
    },
    stopQueue() {
      clearTimer();
      returnToQueue([...active.values()].filter((attempt) => !attempt.hasStartedSending()));
      state = { ...state, isStopped: true, isPaused: false };
      publish();
    },
    resumeQueue,
  };
}
