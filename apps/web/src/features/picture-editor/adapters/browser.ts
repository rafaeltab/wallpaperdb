import type {
  FramedPictureSource,
  LocalPictureSource,
  PictureDecodedLimits,
  PictureOpenResult,
  PictureSelectionPolicy,
} from '../index';
import { gifPictureJob } from './gif';
import type { PictureJob, PictureJobResult } from './protocol';
import { inspectPictureSource } from './source-inspection';
import { staticPictureJob } from './static';
import { yieldPictureWork } from './yield';

function cancelled() {
  return new DOMException('Picture processing cancelled.', 'AbortError');
}

let fallbackReservation: Promise<void> | undefined;

function waitForFallback(reservation: Promise<void>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort);
      reject(cancelled());
    };
    signal.addEventListener('abort', abort, { once: true });
    reservation.then(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    });
  });
}

async function fallback(job: PictureJob, signal: AbortSignal) {
  while (fallbackReservation) await waitForFallback(fallbackReservation, signal);
  signal.throwIfAborted();
  let release = () => {};
  fallbackReservation = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    return await fallbackWork(job, signal);
  } finally {
    fallbackReservation = undefined;
    release();
  }
}

async function fallbackWork(
  job: PictureJob,
  signal: AbortSignal
): Promise<Extract<PictureJobResult, { ok: true }>> {
  await yieldPictureWork(signal);
  const gif = await gifPictureJob(job, signal, false);
  if (gif) return gif;
  let image: ImageBitmap | HTMLImageElement;
  let sourceUrl: string | undefined;
  if (typeof createImageBitmap !== 'undefined') {
    image = await createImageBitmap(job.file, {
      imageOrientation: 'from-image',
      colorSpaceConversion: 'default',
    });
  } else {
    image = new Image();
    sourceUrl = URL.createObjectURL(job.file);
    image.src = sourceUrl;
    try {
      await image.decode();
    } catch (cause) {
      URL.revokeObjectURL(sourceUrl);
      throw cause;
    }
  }
  try {
    signal.throwIfAborted();
    const dimensions =
      image instanceof HTMLImageElement
        ? { width: image.naturalWidth, height: image.naturalHeight }
        : { width: image.width, height: image.height };
    const canvas = document.createElement('canvas');
    const result = await staticPictureJob(job, dimensions, canvas, async (context, crop) => {
      // Bound each synchronous draw and let cancellation and painting run between strips.
      for (let y = 0; y < canvas.height; y += 64) {
        await yieldPictureWork(signal);
        const strip = Math.min(64, canvas.height - y);
        context.drawImage(
          image,
          crop.x,
          crop.y + (crop.height * y) / canvas.height,
          crop.width,
          (crop.height * strip) / canvas.height,
          0,
          y,
          canvas.width,
          strip
        );
      }
    });
    signal.throwIfAborted();
    return result;
  } finally {
    if ('close' in image) image.close();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
  }
}

async function runJob(
  job: PictureJob,
  signal: AbortSignal
): Promise<Extract<PictureJobResult, { ok: true }>> {
  signal.throwIfAborted();
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined')
    return fallback(job, signal);
  const result = await new Promise<PictureJobResult>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    } catch {
      resolve({ ok: false, message: 'Worker unavailable.', unsupported: true });
      return;
    }
    const cleanup = () => {
      signal.removeEventListener('abort', abort);
      worker.terminate();
    };
    const abort = () => {
      cleanup();
      reject(cancelled());
    };
    signal.addEventListener('abort', abort, { once: true });
    worker.onmessage = (event: MessageEvent<PictureJobResult>) => {
      cleanup();
      resolve(event.data);
    };
    worker.onerror = () => {
      cleanup();
      resolve({ ok: false, message: 'Worker unavailable.', unsupported: true });
    };
    worker.postMessage(job);
  });
  signal.throwIfAborted();
  if (result.ok) return result;
  if (result.unsupported) return fallback(job, signal);
  throw new Error(`Unable to process this picture. ${result.message}`);
}

async function openLocalSource(
  file: Blob,
  limits: PictureDecodedLimits | undefined,
  signal: AbortSignal
): Promise<LocalPictureSource<Blob>> {
  const preview = await runJob({ action: 'preview', file, limits }, signal);
  let disposed = false;
  const work = new Set<AbortController>();
  return {
    width: preview.width,
    height: preview.height,
    preview: preview.blob,
    async process(crop, policy, signal) {
      if (disposed) throw cancelled();
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
      work.add(controller);
      try {
        const result = await runJob(
          { action: 'process', file, crop, policy, limits, frameCount: preview.frameCount },
          controller.signal
        );
        if (result.blob.type !== policy.output.mimeType)
          throw new Error('This browser cannot encode WebP pictures. Try another browser.');
        if (result.blob.size > policy.maxOutputBytes)
          throw new Error(
            `Processed picture exceeds the ${policy.maxOutputBytes.toLocaleString()} byte limit. Choose another picture.`
          );
        return result.blob;
      } finally {
        signal.removeEventListener('abort', abort);
        work.delete(controller);
      }
    },
    dispose() {
      disposed = true;
      for (const controller of work) controller.abort();
      work.clear();
    },
  };
}

async function openFramedSource(file: Blob, signal: AbortSignal): Promise<PictureOpenResult<Blob>> {
  try {
    const { width, height, blob } = await runJob({ action: 'preview', file }, signal);
    const source: FramedPictureSource<Blob> = {
      width,
      height,
      preview: blob,
      original: file,
      dispose: () => undefined,
    };
    return { ok: true, source };
  } catch (cause) {
    if (signal.aborted) throw cause;
    return {
      ok: false,
      refusal:
        'This browser cannot show a preview of this HDR picture. Try another browser or choose another picture.',
    };
  }
}

export async function openPicture(
  file: Blob,
  policy: PictureSelectionPolicy,
  limits: PictureDecodedLimits | undefined,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<PictureOpenResult<Blob>> {
  const inspection = await inspectPictureSource(file, policy, signal);
  if (inspection.kind === 'refused') return { ok: false, refusal: inspection.refusal };
  if (inspection.kind === 'error')
    return inspection.retryable
      ? { ok: false, error: inspection.error, retryable: true }
      : { ok: false, error: inspection.error };
  if (inspection.kind === 'hdr') return openFramedSource(file, signal);
  onLocalDecode?.();
  signal.throwIfAborted();
  return { ok: true, source: await openLocalSource(file, limits, signal) };
}
