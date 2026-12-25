import type { RecognizedPicture } from './contract';

export const unclearPictureMessage =
  'Unable to tell whether this picture is HDR, because its color information is damaged or contradictory. Choose another picture.';

/** Tells why the editor does not open a picture, or null when it does. */
export function pictureRefusal(picture: RecognizedPicture): string | null {
  if (picture.kind === 'sdr') return null;
  if (picture.kind === 'hdr')
    return 'This is an HDR picture. Profile pictures do not support HDR yet. Choose an SDR picture.';
  return {
    'unsupported-hdr': 'This kind of HDR picture is not supported. Choose another picture.',
    heic: 'HEIC pictures are not supported. Choose another picture.',
    unclear: unclearPictureMessage,
  }[picture.reason];
}
