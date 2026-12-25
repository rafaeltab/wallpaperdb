import {
  MAX_FILES_PER_BATCH,
  type QueuedFile,
  type UploadError,
  type UploadQueueDependencies,
  type UploadQueueSnapshot,
  type UploadQueueState,
  type UploadResult,
} from './contract';

const MAX_RATE_LIMIT_RETRIES = 2;
/** With the doubling pauses below, a file survives an outage of about 46 seconds. */
const MAX_OUTAGE_RETRIES = 5;
/** Seconds to pause when the response does not say how long. Each further pause doubles it. */
const DEFAULT_COOLDOWN = { rate_limit: 60, unavailable: 2 };
const LONGEST_OUTAGE_COOLDOWN = 16;

interface Attempt {
  readonly id: string;
  /** The pause after which it started. */
  readonly round: number;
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
  const outageFailures = new Map<string, number>();
  /** Consecutive pauses without any answer from the services. */
  let outagePauses = 0;
  let round = 0;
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
      round++;
      retryInterruptedFiles();
    }
    publish();
    processNext();
  }

  function resetRetries() {
    forgetInterruptedFiles();
    automaticRetries.clear();
    resetOutage();
  }

  function resetOutage() {
    outageFailures.clear();
    outagePauses = 0;
  }

  function forgetFileRetries(id: string) {
    automaticRetries.delete(id);
    outageFailures.delete(id);
  }

  function pauseForRateLimit(id: string, retryAfter: number | undefined) {
    const retries = automaticRetries.get(id) ?? 0;
    // Files interrupted together share one cooldown. Only the first spends a retry, so a rate
    // limit smaller than the number of active files still lets the whole batch through.
    if (cooldownCharged) interruptedIds.add(id);
    else {
      cooldownCharged = true;
      if (retries < MAX_RATE_LIMIT_RETRIES) {
        interruptedIds.add(id);
        automaticRetries.set(id, retries + 1);
      }
    }
    if (interruptedIds.has(id)) updateFile(id, { status: 'pending' });
    pause(retryDelay(retryAfter, DEFAULT_COOLDOWN.rate_limit * 2 ** retries));
  }

  /** An offline browser explains the failure, and a stopped queue keeps its files for later. */
  function countOutageFailure(id: string) {
    if (!dependencies.isOnline()) resetOutage();
    else if (!state.isStopped) outageFailures.set(id, (outageFailures.get(id) ?? 0) + 1);
    else outageFailures.delete(id);
    return outageFailures.get(id) ?? 0;
  }

  function pauseForOutage({ id, round: startedIn }: Attempt, error: UploadError) {
    const failures = countOutageFailure(id);
    // An upload from before the last pause says nothing about the service after it.
    const startsPause = !cooldownCharged && startedIn === round;
    if (startsPause) {
      cooldownCharged = true;
      if (failures > 0) outagePauses++;
      if (outagePauses > MAX_OUTAGE_RETRIES && !state.isStopped) {
        failPendingFiles(error);
        return;
      }
    }
    if (failures <= MAX_OUTAGE_RETRIES) {
      interruptedIds.add(id);
      updateFile(id, { status: 'pending' });
    }
    const seconds = DEFAULT_COOLDOWN.unavailable * 2 ** Math.max(0, outagePauses - 1);
    if (startsPause || error.retryAfter)
      pause(retryDelay(error.retryAfter, Math.min(seconds, LONGEST_OUTAGE_COOLDOWN)));
  }

  /** Testing every file against a dead service would take minutes, so they all wait for the user. */
  function failPendingFiles(error: UploadError) {
    for (const file of state.files)
      if (file.status === 'pending') updateFile(file.id, { status: 'failed', error });
    clearTimer();
    state = { ...state, isPaused: false, pausedUntil: null };
    resetRetries();
  }

  function pause(delayMs: number) {
    // The cooldown also protects later files when this file exhausts its retries.
    const now = dependencies.clock.now();
    const pausedUntil = Math.max(state.pausedUntil ?? 0, now + delayMs);
    const delay = pausedUntil - now;
    state = { ...state, isPaused: !state.isStopped, pausedUntil };
    clearTimer();
    if (enabled && !state.isStopped) cancelTimer = dependencies.clock.schedule(delay, resumeQueue);
  }

  function fail(attempt: Attempt, error: UploadError) {
    updateFile(attempt.id, { status: 'failed', error });
    if (error.type === 'rate_limit') pauseForRateLimit(attempt.id, error.retryAfter);
    if (error.type === 'unavailable') pauseForOutage(attempt, error);
  }

  function settle(attempt: Attempt, result: UploadResult) {
    const { id } = attempt;
    if (result.error?.type !== 'unavailable') outagePauses = 0;
    if (result.pending && result.response) {
      updateFile(id, { status: 'confirming', response: result.response, error: undefined });
    } else if (result.success && result.response) {
      forgetFileRetries(id);
      updateFile(id, {
        status: result.isDuplicate ? 'duplicate' : 'success',
        response: result.response,
        error: undefined,
      });
    } else {
      fail(attempt, result.error ?? { type: 'server', message: 'Upload returned no result' });
    }
    state = { ...state, isProcessing: active.size > 0 };
    if (
      state.isStopped &&
      !state.files.some((file) => file.status === 'pending' || file.status === 'uploading')
    ) {
      state = initialState<TFile>();
      resetRetries();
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
    settle(attempt, result);
  }

  function nextFile() {
    const pending = state.files.filter((file) => file.status === 'pending');
    if (outagePauses < 2) return pending[0];
    // A different file each time, so that one file that always fails cannot look like an outage.
    const failures = (file: QueuedFile<TFile>) => outageFailures.get(file.id) ?? 0;
    return pending.sort((a, b) => failures(a) - failures(b))[0];
  }

  function hasFreeSlot() {
    if (active.size >= dependencies.maxActiveUploads) return false;
    // After a failed retry one file tests the service, and the others wait for its result.
    return outagePauses < 2 || ![...active.values()].some((attempt) => attempt.round === round);
  }

  function processNext() {
    while (enabled && !state.isPaused && !state.isStopped && hasFreeSlot()) {
      const next = nextFile();
      if (!next) return;
      const attempt: Attempt = {
        id: next.id,
        round,
        cancel: () => {},
        hasStartedSending: () => false,
      };
      active.set(next.id, attempt);
      interruptedIds.delete(next.id);
      updateFile(next.id, { status: 'uploading', error: undefined });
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
        resetRetries();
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
      resetOutage();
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
      for (const { file } of state.files) dependencies.discard(file);
      resetRetries();
      state = initialState<TFile>();
      publish();
    },
    stopQueue() {
      clearTimer();
      returnToQueue([...active.values()].filter((attempt) => !attempt.hasStartedSending()));
      state = { ...state, isStopped: true, isPaused: false };
      publish();
    },
    resumeQueue() {
      resetOutage();
      resumeQueue();
    },
  };
}
