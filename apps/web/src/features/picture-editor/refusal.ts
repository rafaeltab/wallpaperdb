import type { PictureSelectionPolicy, RecognizedPicture } from './contract';

const units = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });

/** Why the editor cannot open a picture, judged before it is decoded. */
export function pictureRefusal(
  picture: RecognizedPicture,
  size: number,
  { models, maxBytes }: PictureSelectionPolicy['temporaryInput']
): string | null {
  if (picture.kind === 'sdr') return null;
  if (picture.kind === 'hdr') {
    if (!models.includes(picture.model))
      return 'Profile pictures do not support this kind of HDR picture yet. Choose another picture.';
    return size > maxBytes
      ? `This HDR picture is larger than ${units.format(maxBytes / 1048576)} MiB. Choose a smaller picture.`
      : null;
  }
  return {
    'unsupported-hdr': 'This kind of HDR picture is not supported. Choose another picture.',
    heic: 'HEIC pictures are not supported. Choose another picture.',
    unclear:
      'Unable to tell whether this picture is HDR, because its color information is damaged or contradictory. Choose another picture.',
  }[picture.reason];
}
