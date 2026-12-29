/** Rendition worker exit codes, shared by the worker and the processor that reads them. They
 * avoid the codes Node itself uses, so a worker that crashes before classifying its failure
 * (for example while loading native modules) is never mistaken for a rejection of its bytes. */
export const workerExits = {
  processing: 64,
  mismatchedBytes: 65,
  unsupportedSource: 66,
  environment: 67,
} as const;

/** Exits the same bytes and facts reproduce on every retry. */
export const persistentWorkerExits: ReadonlySet<unknown> = new Set([
  workerExits.processing,
  workerExits.mismatchedBytes,
  workerExits.unsupportedSource,
]);

/** Node system errors carry an errno code (ENOSPC, EMFILE, EIO, ...); Node allocation failures
 * and libvips host errors are recognisable only by message. Other errors come from decoding or
 * encoding the bytes. */
export function workerExitFor(error: unknown) {
  const fields = typeof error === 'object' && error !== null ? error : {};
  const code = Reflect.get(fields, 'code');
  const message = Reflect.get(fields, 'message');
  const host =
    (typeof code === 'string' && /^(E[A-Z]+|ERR_MEMORY_ALLOCATION_FAILED)$/.test(code)) ||
    (typeof message === 'string' && /unix error:|out of memory|allocation failed/i.test(message));
  return host ? workerExits.environment : workerExits.processing;
}

/** Whether a native child's failure repeats on every retry of the same bytes. */
export function failedPersistently(failure: unknown): boolean {
  if (!(failure instanceof Error) || typeof failure.cause !== 'object' || failure.cause === null)
    return false;
  return (
    persistentWorkerExits.has(Reflect.get(failure.cause, 'code')) &&
    Reflect.get(failure.cause, 'aborted') === false
  );
}
