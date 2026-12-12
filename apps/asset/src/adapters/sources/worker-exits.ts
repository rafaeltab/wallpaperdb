/** Rendition worker exit codes, shared by the worker and the processor that reads them. */
export const workerExits = {
  /** libvips could not decode, transform or encode the bytes. */
  processing: 1,
  /** The streamed bytes differ from their recorded length or digest. */
  mismatchedBytes: 2,
  /** The bytes are not a Source the worker can process. */
  unsupportedSource: 3,
  /** The host failed the worker: file system, memory or an unexpected crash. */
  environment: 4,
} as const;

/** Exits the same bytes and facts reproduce on every retry. */
export const persistentWorkerExits: ReadonlySet<unknown> = new Set([
  workerExits.processing,
  workerExits.mismatchedBytes,
  workerExits.unsupportedSource,
]);
