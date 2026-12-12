/** Rendition worker exit codes, shared by the worker and the processor that reads them. They
 * avoid the codes Node itself uses, so a worker that crashes before classifying its failure
 * (for example while loading native modules) is never mistaken for a rejection of its bytes. */
export const workerExits = {
  processing: 64,
  mismatchedBytes: 65,
  unsupportedSource: 66,
  /** The host failed the worker: file system, descriptors or memory. */
  environment: 67,
} as const;

/** Exits the same bytes and facts reproduce on every retry. */
export const persistentWorkerExits: ReadonlySet<unknown> = new Set([
  workerExits.processing,
  workerExits.mismatchedBytes,
  workerExits.unsupportedSource,
]);

/** Node system errors carry an errno code (ENOSPC, EMFILE, EIO, ...); libvips reports host
 * errors in its message ("unix error: ...", "out of memory"). Other errors come from decoding
 * or encoding the bytes. */
export function workerExitFor(error: unknown) {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const host =
    (typeof code === 'string' && /^E[A-Z]+$/.test(code)) ||
    (typeof message === 'string' && /unix error:|out of memory/i.test(message));
  return host ? workerExits.environment : workerExits.processing;
}
