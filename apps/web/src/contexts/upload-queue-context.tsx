import { MAX_FILES_PER_BATCH } from '#src/features/upload-queue/index.js';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import type {
  QueuedFile as QueueFile,
  UploadQueueState as QueueState,
} from '#src/features/upload-queue/index.js';
import { createBrowserUploadQueue } from '#src/features/upload-queue/adapters/browser.js';

export type {
  FileStatus,
  UploadError,
  UploadErrorType,
  UploadResponse,
} from '#src/features/upload-queue/index.js';
export { MAX_FILES_PER_BATCH } from '#src/features/upload-queue/index.js';
export type QueuedFile = QueueFile<File>;
export type UploadQueueState = QueueState<File>;

type BrowserUploadQueue = ReturnType<typeof createBrowserUploadQueue>;
type UploadQueueContextValue = ReturnType<BrowserUploadQueue['getSnapshot']> &
  Pick<
    BrowserUploadQueue,
    | 'addFiles'
    | 'clearCompleted'
    | 'resumeConfirming'
    | 'retryFailed'
    | 'cancelAll'
    | 'stopQueue'
    | 'resumeQueue'
  >;

const UploadQueueContext = createContext<UploadQueueContextValue | undefined>(undefined);

export function UploadQueueProvider({
  children,
  ownerId,
}: {
  children: ReactNode;
  ownerId?: string | null;
}) {
  const [session, setSession] = useState(() => ({ ownerId, queue: createBrowserUploadQueue() }));
  if (session.ownerId !== ownerId) {
    setSession({ ownerId, queue: createBrowserUploadQueue() });
  }
  const { queue } = session;
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  useEffect(() => queue.activate(), [queue]);

  const value: UploadQueueContextValue = {
    ...snapshot,
    addFiles: queue.addFiles,
    clearCompleted: queue.clearCompleted,
    retryFailed: queue.retryFailed,
    resumeConfirming: queue.resumeConfirming,
    cancelAll: queue.cancelAll,
    stopQueue: queue.stopQueue,
    resumeQueue: queue.resumeQueue,
  };

  return <UploadQueueContext.Provider value={value}>{children}</UploadQueueContext.Provider>;
}

export function useUploadQueue() {
  const context = useContext(UploadQueueContext);
  if (!context) throw new Error('useUploadQueue must be used within an UploadQueueProvider');
  return context;
}

export const uploadQueueContextDependencies = { MAX_FILES_PER_BATCH, UploadQueueProvider, useUploadQueue };
