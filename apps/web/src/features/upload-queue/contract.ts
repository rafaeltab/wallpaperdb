export const MAX_FILES_PER_BATCH = 200;

export type FileStatus =
  | 'pending'
  | 'uploading'
  | 'confirming'
  | 'success'
  | 'failed'
  | 'duplicate';
export type UploadErrorType = 'rate_limit' | 'unavailable' | 'validation' | 'server' | 'network';

export interface UploadError {
  type: UploadErrorType;
  message: string;
  retryAfter?: number;
}

interface UploadResponse {
  wallpaperId: string;
  userId?: string;
  assetId?: string | null;
  sourceId?: string | null;
  uploadState: string;
  fileType?: string;
  mimeType?: string;
  fileSizeBytes?: number;
  width?: number;
  height?: number;
  aspectRatio?: number;
  uploadedAt?: string;
}

export interface UploadResult {
  pending?: boolean;
  success: boolean;
  isDuplicate: boolean;
  response?: UploadResponse;
  error?: UploadError;
}

export interface QueuedFile<TFile> {
  id: string;
  file: TFile;
  status: FileStatus;
  error?: UploadError;
  response?: UploadResponse;
}

export interface UploadQueueState<TFile> {
  files: QueuedFile<TFile>[];
  isProcessing: boolean;
  isPaused: boolean;
  isStopped: boolean;
  pausedUntil: number | null;
}

export interface UploadQueueSnapshot<TFile> {
  state: UploadQueueState<TFile>;
  counts: Record<FileStatus | 'total', number>;
  progress: number;
}

export interface UploadQueueDependencies<TFile> {
  readonly maxActiveUploads: number;
  upload: (file: TFile) => {
    result: Promise<UploadResult>;
    cancel: () => void;
    /** Until then the file can return to the queue without repeating its transfer. */
    hasStartedSending: () => boolean;
  };
  /** The user removed this unfinished file from the queue. */
  discard: (file: TFile) => void;
  isOnline: () => boolean;
  clock: {
    now: () => number;
    schedule: (delayMs: number, callback: () => void) => () => void;
  };
}
