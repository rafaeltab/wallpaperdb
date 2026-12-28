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

function admitLocal(
  declaredType: string,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode: (() => void) | undefined,
  result: SourceInspection
): SourceInspection {
  const format = checkFormatAllowed(declaredType, policy.acceptedSourceFormats);
  if (format) return format;
  onLocalDecode?.();
  signal.throwIfAborted();
  return result;
}

async function dispatchInspection(
  bytes: ReturnType<typeof pictureBytes>,
  file: Blob,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<SourceInspection> {
  const start = text(await bytes.peek(16));
  if (start.startsWith('\xff\xd8\xff'))
    return inspectJpeg(bytes, file.type, policy, signal, onLocalDecode);
  if (start.startsWith('\x89PNG\r\n\x1a\n'))
    return inspectPng(bytes, file.type, policy, signal, onLocalDecode);
  if (start.startsWith('RIFF') && start.slice(8, 12) === 'WEBP')
    return inspectWebp(bytes, file.type, policy, signal, onLocalDecode);
  if (start.startsWith('GIF87a') || start.startsWith('GIF89a'))
    return admitLocal(file.type, policy, signal, onLocalDecode, { kind: 'local' });
  if (start.length >= 16 && start.slice(4, 8) === 'ftyp') {
    const heif = await inspectHeif(bytes, policy.temporaryInput);
    if (heif) return heif;
  }
  return admitLocal(file.type, policy, signal, onLocalDecode, invalidLocal(invalidSourceRefusal));
}

export async function inspectPictureSource(
  file: Blob,
  policy: PictureSelectionPolicy,
  signal: AbortSignal,
  onLocalDecode?: () => void
): Promise<SourceInspection> {
  const bytes = pictureBytes(file, signal);
  let localDecodeStarted = false;
  const notifyLocalDecode = () => {
    localDecodeStarted = true;
    onLocalDecode?.();
  };
  try {
    return await dispatchInspection(bytes, file, policy, signal, notifyLocalDecode);
  } catch (cause) {
    if (cause instanceof ReadFailure)
      return localDecodeStarted
        ? invalidLocal('Unable to read this picture. Choose it again.')
        : refused('Unable to read this picture. Choose it again.');
    if (cause instanceof DamagedPicture || cause instanceof UnclearRange)
      return localDecodeStarted
        ? invalidLocal('Unable to read this picture. Choose it again.')
        : unclearHdr;
    throw cause;
  }
}
