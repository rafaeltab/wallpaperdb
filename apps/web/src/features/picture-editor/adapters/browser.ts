import type {
  FramedPictureSource,
  LocalPictureSource,
  PictureDecodedLimits,
  PictureSelectionPolicy,
} from '../index';
import type { PictureJob, PictureJobResult } from './protocol';
import { gifPictureJob } from './gif';
import { staticPictureJob } from './static';
import { pictureBytes } from './recognition/bytes';
import { avifExtent } from './recognition/heif';
import { yieldPictureWork } from './yield';
import { validateSourceDimensions } from './source';
import { validateCompleteJpeg } from './jpeg';

function cancelled() {
  return new DOMException('Picture processing cancelled.', 'AbortError');
}

const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

function sourceFormat(bytes: Uint8Array) {
  const text = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (pngSignature.every((byte, index) => byte === bytes[index])) return 'png';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp';
  if (['GIF87a', 'GIF89a'].includes(text(0, 6))) return 'gif';
  return undefined;
}

async function validatePngSource(file: Blob, signal: AbortSignal) {
  let offset = 8;
  while (offset + 12 <= file.size) {
    const header = new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
    signal.throwIfAborted();
    const size = new DataView(header.buffer).getUint32(0);
    const type = String.fromCharCode(...header.slice(4, 8));
    if (offset + 12 + size > file.size) break;
    if (type === 'acTL')
      throw new Error(
        'Animated PNG pictures are not supported as an editor source. Choose a GIF to preserve animation.'
      );
    offset += 12 + size;
    if (type === 'IEND') {
      await validateSourceDimensions(file, 'png', signal);
      return;
    }
  }
  throw new Error('Choose a valid PNG picture.');
}

async function validateWebpSource(file: Blob, bytes: Uint8Array, signal: AbortSignal) {
  let chunks = 0;
  if (String.fromCharCode(...bytes.slice(12, 16)) === 'VP8X' && bytes[20] & 2)
    throw new Error(
      'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.'
    );
  for (let offset = 12; offset + 8 <= file.size; ) {
    if (++chunks % 256 === 0) await yieldPictureWork(signal);
    const header = new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer());
    signal.throwIfAborted();
    const type = String.fromCharCode(...header.slice(0, 4));
    if (type === 'ANMF')
      throw new Error(
        'Animated WebP pictures are not supported as an editor source. Choose a GIF to preserve animation.'
      );
    const size = new DataView(header.buffer).getUint32(4, true);
    const next = offset + 8 + size + (size % 2);
    if (next > file.size) throw new Error('Unable to decode this WebP picture.');
    offset = next;
  }
  return validateSourceDimensions(file, 'webp', signal);
}

async function validateSource(file: Blob, signal: AbortSignal) {
  const bytes = new Uint8Array(await file.slice(0, 30).arrayBuffer());
  signal.throwIfAborted();
  const format = sourceFormat(bytes);
  if (!format) throw new Error('Choose a valid JPEG, PNG, WebP, or GIF picture.');
  if (format === 'gif') return;
  if (format === 'png') return validatePngSource(file, signal);
  if (format === 'webp') return validateWebpSource(file, bytes, signal);
  await validateSourceDimensions(file, 'jpeg', signal);
  await validateCompleteJpeg(file, signal);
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

/** Public browser adapter: source pixels stay local; only process() returns uploadable bytes. */
export async function openPictureSource(
  file: Blob,
  signal: AbortSignal,
  limits?: PictureDecodedLimits
): Promise<LocalPictureSource<Blob>> {
  await validateSource(file, signal);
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

/** Decodes an HDR picture as this browser shows it, only to frame it. Asset crops the original. */
export async function openHdrPictureSource(
  file: Blob,
  signal: AbortSignal,
  { maxPixels, animation }: PictureSelectionPolicy['temporaryInput']
): Promise<FramedPictureSource<Blob>> {
  const { pixels, frames } = await avifExtent(pictureBytes(file, signal));
  if (pixels > maxPixels)
    throw new Error(
      `This HDR picture has more than ${Math.floor(maxPixels / 1_000_000)} million pixels. Choose a smaller picture.`
    );
  if (frames > 1 && (frames > animation.maxFrames || frames * pixels > animation.maxPixels))
    throw new Error(
      `This HDR animation is too long or too large: ${frames} frames of ${(pixels / 1_000_000).toFixed(1)} million pixels. Choose a shorter or smaller one.`
    );
  try {
    const { width, height, blob } = await runJob({ action: 'preview', file }, signal);
    return { width, height, preview: blob, original: file, dispose: () => undefined };
  } catch (cause) {
    if (signal.aborted) throw cause;
    throw new Error(
      'This browser cannot show a preview of this HDR picture. Try another browser or choose another picture.',
      { cause }
    );
  }
}
