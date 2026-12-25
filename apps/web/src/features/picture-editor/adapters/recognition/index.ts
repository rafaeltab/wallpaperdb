import type { RecognizedPicture } from '../../index';
import { DamagedPicture, pictureBytes, text, UnclearRange } from './bytes';
import { recognizeHeif } from './heif';
import { recognizeJpeg } from './jpeg';
import { recognizePng } from './png';
import { recognizeWebp } from './webp';

/** Reads what a file's container and metadata say about HDR, before anything decodes it.
 * This is an early hint: Asset's inspection decides what it accepts. */
export async function recognizePicture(
  file: Blob,
  signal: AbortSignal
): Promise<RecognizedPicture> {
  const bytes = pictureBytes(file, signal);
  if (file.size < 16) return { kind: 'sdr' };
  const start = text(await bytes.read(0, 16));
  try {
    if (start.startsWith('\xff\xd8\xff')) return await recognizeJpeg(bytes, signal);
    if (start.startsWith('\x89PNG\r\n\x1a\n')) return await recognizePng(bytes, signal);
    if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP')
      return await recognizeWebp(bytes);
    if (start.slice(4, 8) === 'ftyp') return await recognizeHeif(bytes);
  } catch (cause) {
    if (cause instanceof DamagedPicture || cause instanceof UnclearRange)
      return { kind: 'refused', reason: 'unclear' };
    throw cause;
  }
  return { kind: 'sdr' };
}
