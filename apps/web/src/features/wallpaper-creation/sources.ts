import type { WallpaperStatus } from './contract';
export type SourceMutation =
  | { readonly operation: 'add' }
  | { readonly operation: 'replace-one'; readonly targetSourceId: string };
export interface ManagedCandidate {
  readonly operation?: 'add' | 'replace-one' | 'replace-set';
  readonly targetSourceId?: string;
  readonly candidateId: string;
  readonly expectedSourceSetRevision: string;
  readonly status: string;
  readonly sourceId?: string;
  readonly reason?: string;
}
export interface OwnedSources {
  readonly defaultSourceId?: string | null;
  readonly hasPendingCandidates: boolean;
  readonly nextCandidateCursor?: string;
  readonly sourceSetRevision: string;
  readonly sources: readonly {
    readonly sourceId: string;
    readonly facts?: { readonly width: number; readonly height: number };
  }[];
  readonly candidates: readonly ManagedCandidate[];
}
export interface SourceBatchApi<TFile> {
  readonly identifier: () => string;
  readonly begin: (key: string, signal: AbortSignal) => Promise<WallpaperStatus>;
  readonly wallpaper: (id: string, signal: AbortSignal) => Promise<WallpaperStatus>;
  readonly list: (asset: string, signal: AbortSignal) => Promise<OwnedSources>;
  readonly create: (
    asset: string,
    key: string,
    revision: string,
    signal: AbortSignal,
    mutation?: SourceMutation
  ) => Promise<ManagedCandidate>;
  readonly status: (asset: string, id: string, signal: AbortSignal) => Promise<ManagedCandidate>;
  readonly upload: (
    asset: string,
    id: string,
    file: TFile,
    signal: AbortSignal
  ) => Promise<ManagedCandidate>;
  readonly expectSource: (
    wallpaper: string,
    candidate: string,
    intent: string,
    signal: AbortSignal
  ) => Promise<void>;
  readonly accept: (
    asset: string,
    id: string,
    revision: string,
    correlation: string,
    signal: AbortSignal,
    mutation?: SourceMutation
  ) => Promise<ManagedCandidate>;
  readonly cancel: (asset: string, id: string, signal: AbortSignal) => Promise<void>;
  readonly wait: (signal: AbortSignal) => Promise<void>;
}
export class SourceIntakeError extends Error {
  readonly restartCandidate: boolean;
  constructor(message: string, restartCandidate = false) {
    super(message);
    this.restartCandidate = restartCandidate;
  }
}
/** The service could not be reached or cannot answer now. Repeating the request is safe. */
export class ServiceUnavailableError extends Error {
  readonly retryAfter?: number;
  readonly rateLimited: boolean;
  constructor(message: string, retryAfter?: number, rateLimited = false) {
    super(message);
    this.retryAfter = retryAfter;
    this.rateLimited = rateLimited;
  }
}
interface Receipt {
  readonly key: string;
  readonly revision: string;
  readonly initial: boolean;
  readonly mutation: SourceMutation;
  candidate?: ManagedCandidate;
}
export interface SourceUploadRow<TFile> {
  readonly id: string;
  readonly name: string;
  readonly value: TFile;
  readonly status: 'pending' | 'uploading' | 'accepted' | 'failed' | 'confirming';
  readonly sourceId?: string;
  readonly targetSourceId?: string;
  readonly message?: string;
  readonly receipt?: Receipt;
  readonly restart?: boolean;
}
function cancellableInitial(receipt: Receipt | undefined, signal: AbortSignal) {
  if (receipt?.initial && receipt.candidate && !signal.aborted)
    return { receipt, candidate: receipt.candidate };
  return undefined;
}

function failureFields(error: unknown, restart: boolean, aborted: boolean) {
  return {
    status: aborted ? ('confirming' as const) : ('failed' as const),
    restart,
    message: aborted
      ? 'Upload interrupted. Reselect the same file after refresh or retry here.'
      : error instanceof Error
        ? error.message
        : 'Source progress is saved. Retry this file.',
  };
}

function requireBatchAsset(wallpaper: WallpaperStatus): string {
  const asset = wallpaper.assetId;
  if (!asset || wallpaper.state === 'failed')
    throw new Error('Wallpaper is waiting for its Asset. Retry this saved request.');
  return asset;
}

/** One batch owns its files, captured candidate intents and originating UI lifetime.
 * The Asset service owns membership. A failed initial candidate may be superseded
 * only after a definitive rejection/cancellation; ambiguous acceptance pauses intake. */
export function createWallpaperSourceBatch<TFile>(
  api: SourceBatchApi<TFile>,
  target: { readonly creationKey: string } | { readonly wallpaperId: string }
) {
  let wallpaper: WallpaperStatus | undefined;
  let rows: readonly SourceUploadRow<TFile>[] = [];
  let busy = false;
  const pendingCount = () =>
    rows.filter(
      (row) => row.status === 'pending' || row.status === 'uploading' || row.id === blockedInitial
    ).length;
  let current: {
    readonly rows: typeof rows;
    readonly busy: boolean;
    readonly canResume: boolean;
    readonly canIntake: boolean;
    readonly wallpaperId?: string;
    readonly assetId?: string;
  } = { rows, busy, canResume: false, canIntake: true };
  const listeners = new Set<() => void>();
  const publish = () => {
    current = {
      rows,
      busy,
      canIntake: !busy && pendingCount() < 16,
      canResume: !busy && !blockedInitial && rows.some((row) => row.status === 'pending'),
      ...(wallpaper
        ? {
            wallpaperId: wallpaper.wallpaperId,
            ...(wallpaper.assetId ? { assetId: wallpaper.assetId } : {}),
          }
        : {}),
    };
    for (const listener of listeners) listener();
  };
  const update = (id: string, change: Partial<SourceUploadRow<TFile>>) => {
    rows = rows.map((row) => (row.id === id ? { ...row, ...change } : row));
    publish();
  };
  let running: Promise<void> | undefined;
  let blockedInitial: string | undefined;
  async function prepareReceipt(
    row: SourceUploadRow<TFile>,
    asset: string,
    signal: AbortSignal
  ): Promise<Receipt> {
    const saved = await api.list(asset, signal);
    if (saved.sources.length === 0 && saved.hasPendingCandidates)
      throw new Error(
        'An initial Source is still pending. Resume its saved candidate before selecting another file.'
      );
    if (
      row.targetSourceId &&
      !saved.sources.some((source) => source.sourceId === row.targetSourceId)
    )
      throw new Error(
        'The Source to replace is no longer active. Select a current Source to replace.'
      );
    return {
      mutation: row.targetSourceId
        ? { operation: 'replace-one', targetSourceId: row.targetSourceId }
        : { operation: 'add' },
      key: api.identifier(),
      revision: saved.sourceSetRevision,
      initial: saved.sources.length === 0,
    };
  }

  async function inspectCandidate(
    asset: string,
    receipt: Receipt,
    file: TFile,
    signal: AbortSignal
  ): Promise<ManagedCandidate> {
    let candidate = await (receipt.candidate
      ? api.status(asset, receipt.candidate.candidateId, signal)
      : api.create(asset, receipt.key, receipt.revision, signal, receipt.mutation));
    receipt.candidate = candidate;
    if (candidate.status === 'awaiting-bytes' || candidate.status === 'inspecting') {
      candidate = await api.upload(asset, candidate.candidateId, file, signal);
      receipt.candidate = candidate;
    }
    for (let i = 0; i < 30 && ['inspecting', 'accepting'].includes(candidate.status); i++) {
      await api.wait(signal);
      candidate = await api.status(asset, candidate.candidateId, signal);
      receipt.candidate = candidate;
    }
    return candidate;
  }

  async function acceptCandidate(
    wallpaperId: string,
    asset: string,
    candidateId: string,
    receipt: Receipt,
    signal: AbortSignal
  ): Promise<ManagedCandidate> {
    if (receipt.initial) {
      // Do not replace an in-flight initial intent after another tab won acceptance.
      const saved = await api.list(asset, signal);
      if (saved.sourceSetRevision !== receipt.revision)
        throw new SourceIntakeError(
          'Sources changed. Retry this file against the current set.',
          true
        );
      await api.expectSource(wallpaperId, candidateId, candidateId, signal);
    }
    const candidate = await api.accept(
      asset,
      candidateId,
      receipt.revision,
      candidateId,
      signal,
      receipt.mutation
    );
    receipt.candidate = candidate;
    return candidate;
  }

  async function waitForPublication(currentWallpaper: WallpaperStatus, signal: AbortSignal) {
    for (let i = 0; i < 30 && currentWallpaper.state !== 'published'; i++) {
      await api.wait(signal);
      currentWallpaper = await api.wallpaper(currentWallpaper.wallpaperId, signal);
      wallpaper = currentWallpaper;
    }
    return currentWallpaper.state === 'published';
  }

  function clearBlockedInitial(id: string) {
    if (blockedInitial === id) blockedInitial = undefined;
  }

  async function processRow(
    row: SourceUploadRow<TFile>,
    asset: string,
    currentWallpaper: WallpaperStatus,
    signal: AbortSignal
  ): Promise<'continue' | 'stop'> {
    update(row.id, { status: 'uploading' });
    let receipt = row.receipt;
    let definitiveFailure = false;

    function recordCandidateOutcome(
      candidate: ManagedCandidate,
      receipt: Receipt
    ): 'continue' | 'stop' | 'accepted' {
      if (candidate.status === 'rejected' || candidate.status === 'cancelled') {
        definitiveFailure = true;
        clearBlockedInitial(row.id);
        update(row.id, {
          status: 'failed',
          restart: true,
          message: candidate.reason ?? 'Source rejected. Retry this file independently.',
        });
        return 'continue';
      }
      if (candidate.status !== 'accepted') {
        update(row.id, {
          status: 'confirming',
          message: 'Progress is saved. Check again to resume this file.',
        });
        if (receipt.initial) {
          blockedInitial = row.id;
          return 'stop';
        }
        return 'continue';
      }
      clearBlockedInitial(row.id);
      update(row.id, {
        status: 'accepted',
        sourceId: candidate.sourceId,
        message: undefined,
      });
      return 'accepted';
    }

    async function recordFailure(error: unknown): Promise<'continue' | 'stop'> {
      const restart = error instanceof SourceIntakeError && error.restartCandidate;
      const cancellation = restart ? cancellableInitial(receipt, signal) : undefined;
      if (cancellation) {
        try {
          await api.cancel(asset, cancellation.candidate.candidateId, signal);
          cancellation.receipt.candidate = { ...cancellation.candidate, status: 'cancelled' };
          definitiveFailure = true;
          clearBlockedInitial(row.id);
        } catch {
          /* An ambiguous cancellation must retain the initial intake fence. */
        }
      }
      update(row.id, failureFields(error, restart, signal.aborted));
      const blockIntake = receipt?.initial && !definitiveFailure;
      if (blockIntake) blockedInitial = row.id;
      return signal.aborted || blockIntake ? 'stop' : 'continue';
    }

    try {
      if (row.restart && receipt?.candidate)
        await api.cancel(asset, receipt.candidate.candidateId, signal);
      if (!receipt || row.restart) {
        receipt = await prepareReceipt(row, asset, signal);
        update(row.id, { receipt, restart: false });
      }
      let candidate = await inspectCandidate(asset, receipt, row.value, signal);
      if (candidate.status === 'ready') {
        candidate = await acceptCandidate(
          currentWallpaper.wallpaperId,
          asset,
          candidate.candidateId,
          receipt,
          signal
        );
      }
      const disposition = recordCandidateOutcome(candidate, receipt);
      if (disposition !== 'accepted') return disposition;
      if (receipt.initial && !(await waitForPublication(currentWallpaper, signal))) return 'stop';
      return 'continue';
    } catch (error) {
      return recordFailure(error);
    }
  }

  function pendingRowDisposition(row: SourceUploadRow<TFile>): 'stop' | 'skip' | 'process' {
    if (row.status !== 'pending') return blockedInitial === row.id ? 'stop' : 'skip';
    return blockedInitial && row.id !== blockedInitial ? 'skip' : 'process';
  }

  function failPendingRows(error: unknown) {
    for (const row of rows)
      if (row.status === 'pending')
        update(row.id, {
          status: 'failed',
          message:
            error instanceof Error ? error.message : 'Creation is saved. Retry this request.',
        });
  }

  const batch = {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    addFiles(files: readonly { readonly value: TFile; readonly name: string }[]) {
      if (busy || files.length + pendingCount() > 16) return false;
      rows = [
        ...rows,
        ...files.map((file) => ({ ...file, id: api.identifier(), status: 'pending' as const })),
      ];
      publish();
      return true;
    },
    replace(file: { readonly value: TFile; readonly name: string }, targetSourceId: string) {
      if (busy || pendingCount() >= 16 || !targetSourceId) return false;
      rows = [...rows, { ...file, targetSourceId, id: api.identifier(), status: 'pending' }];
      publish();
      return true;
    },
    resume(file: { readonly value: TFile; readonly name: string }, candidate: ManagedCandidate) {
      if (
        busy ||
        pendingCount() >= 16 ||
        candidate.status === 'accepted' ||
        candidate.operation === 'replace-set' ||
        (candidate.operation === 'replace-one' && !candidate.targetSourceId)
      )
        return false;
      rows = [
        ...rows,
        {
          ...file,
          id: api.identifier(),
          targetSourceId: candidate.targetSourceId,
          status: 'pending',
          restart: ['rejected', 'cancelled'].includes(candidate.status),
          receipt: {
            key: api.identifier(),
            revision: candidate.expectedSourceSetRevision,
            initial: candidate.expectedSourceSetRevision === '0',
            mutation: candidate.targetSourceId
              ? { operation: 'replace-one', targetSourceId: candidate.targetSourceId }
              : { operation: 'add' },
            candidate,
          },
        },
      ];
      publish();
      return true;
    },
    canRetry(id: string): boolean {
      return !busy && (id === blockedInitial || pendingCount() < 16);
    },
    retry(id: string) {
      if (!batch.canRetry(id)) return;
      const row = rows.find((row) => row.id === id);
      if (row && (row.status === 'failed' || row.status === 'confirming'))
        update(id, { status: 'pending', message: undefined });
    },
    run(signal: AbortSignal): Promise<void> {
      if (running) return running;
      busy = true;
      publish();
      running = (async () => {
        try {
          wallpaper =
            'creationKey' in target
              ? await api.begin(target.creationKey, signal)
              : await api.wallpaper(target.wallpaperId, signal);
          publish();
          for (let i = 0; i < 30 && !wallpaper.assetId && wallpaper.state !== 'failed'; i++) {
            await api.wait(signal);
            wallpaper = await api.wallpaper(wallpaper.wallpaperId, signal);
          }
          const asset = requireBatchAsset(wallpaper);
          for (const row of rows) {
            const disposition = pendingRowDisposition(row);
            if (disposition === 'stop') break;
            if (disposition === 'skip') continue;
            signal.throwIfAborted();
            if ((await processRow(row, asset, wallpaper, signal)) === 'stop') break;
          }
        } catch (error) {
          failPendingRows(error);
        } finally {
          busy = false;
          running = undefined;
          publish();
        }
      })();
      return running;
    },
  };
  return batch;
}
