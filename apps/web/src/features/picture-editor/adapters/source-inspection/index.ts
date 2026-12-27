import type { PictureSelectionPolicy } from '../../index';
import { inspectHeif } from './avif';
import { inspectJpeg } from './jpeg';
import { inspectPng } from './png';
import {
  checkFormatAllowed,
  DamagedPicture,
  invalidLocal,
  pictureBytes,
  ReadFailure,
  refused,
  type SourceInspection,
  text,
  UnclearRange,
  unclearHdr,
} from './shared';
import { inspectWebp } from './webp';

const invalidSourceRefusal = 'Choose a valid JPEG, PNG, WebP, or GIF picture.';

/** Inspects a chosen file in a single container pass before any pixel decoding starts. */
export async function inspectPictureSource(
  file: Blob,
  policy: PictureSelectionPolicy,
  signal: AbortSignal
): Promise<SourceInspection> {
  const bytes = pictureBytes(file, signal);
  try {
    const start = text(await bytes.peek(16));
    if (start.startsWith('\xff\xd8\xff'))
      return await inspectJpeg(bytes, file.type, policy, signal);
    if (start.startsWith('\x89PNG\r\n\x1a\n'))
      return await inspectPng(bytes, file.type, policy, signal);
    if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP')
      return await inspectWebp(bytes, file.type, policy, signal);
    if (start.startsWith('GIF87a') || start.startsWith('GIF89a'))
      return (
        checkFormatAllowed(file.type, 'image/gif', policy.acceptedSourceFormats) ?? {
          kind: 'local',
        }
      );
    if (start.length >= 16 && start.slice(4, 8) === 'ftyp') {
      const heif = await inspectHeif(bytes, policy.temporaryInput);
      if (heif) return heif;
    }
    return (
      checkFormatAllowed(file.type, null, policy.acceptedSourceFormats) ??
      invalidLocal(invalidSourceRefusal)
    );
  } catch (cause) {
    if (cause instanceof ReadFailure)
      return refused('Unable to read this picture. Choose it again.');
    if (cause instanceof DamagedPicture || cause instanceof UnclearRange) return unclearHdr;
    throw cause;
  }
}
