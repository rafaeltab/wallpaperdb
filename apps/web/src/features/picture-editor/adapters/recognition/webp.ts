import type { RecognizedPicture } from '../../index';
import { DamagedPicture, type PictureBytes, text } from './bytes';
import { profileTransfer } from './color';

/** WebP can only state HDR through its ICC profile, which has to precede the pixels. */
export async function recognizeWebp(bytes: PictureBytes): Promise<RecognizedPicture> {
  try {
    return (await profileIsHdr(bytes))
      ? { kind: 'refused', reason: 'unsupported-hdr' }
      : { kind: 'sdr' };
  } catch (cause) {
    if (cause instanceof DamagedPicture) return { kind: 'sdr' };
    throw cause;
  }
}

async function profileIsHdr(bytes: PictureBytes): Promise<boolean> {
  if (text(await bytes.read(12, 4)) !== 'VP8X') return false;
  const chunk = await bytes.read(30, 8);
  if (text(chunk, 0, 4) !== 'ICCP') return false;
  return Boolean(await profileTransfer(bytes, 38, chunk.getUint32(4, true)));
}
