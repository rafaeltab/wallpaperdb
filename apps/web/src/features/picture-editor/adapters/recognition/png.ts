import type { RecognizedPicture } from '../../index';
import { DamagedPicture, type PictureBytes, pictureBytes, text } from './bytes';
import { hdrTransfer, profileTransfer } from './color';

const maxProfileBytes = 4 * 1024 * 1024;

/** Inflates an embedded profile up to a limit. A damaged one is ignored, as browsers do. */
async function inflate(compressed: DataView<ArrayBuffer>): Promise<Blob> {
  const chunks: BlobPart[] = [];
  const reader = new Blob([
    new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
  ])
    .stream()
    .pipeThrough(new DecompressionStream('deflate'))
    .getReader();
  try {
    for (let size = 0; size < maxProfileBytes; ) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
    }
    void reader.cancel().catch(() => undefined);
  } catch {
    return new Blob();
  }
  return new Blob(chunks);
}

async function profileIsHdr(chunk: DataView<ArrayBuffer>, signal: AbortSignal): Promise<boolean> {
  const name = text(chunk, 0, Math.min(chunk.byteLength, 80)).split('\0', 1)[0];
  // W3C's early HDR PNG convention gives this name its meaning, whatever the profile holds.
  if (name === 'ITUR_2100_PQ_FULL') return true;
  const start = name.length + 2;
  if (start >= chunk.byteLength) return false;
  const profile = await inflate(
    new DataView(chunk.buffer, chunk.byteOffset + start, chunk.byteLength - start)
  );
  return Boolean(await profileTransfer(pictureBytes(profile, signal)));
}

/** Why one chunk rules a picture out, or null when it does not. */
async function colorRefusal(
  bytes: PictureBytes,
  { type, start, length }: { type: string; start: number; length: number },
  signal: AbortSignal
): Promise<RecognizedPicture | null> {
  if (type !== 'cICP' && type !== 'iCCP') return null;
  if (type === 'cICP' && length !== 4) return { kind: 'refused', reason: 'unclear' };
  const content = await bytes.read(start, length);
  const hdr =
    type === 'cICP' ? hdrTransfer(content.getUint8(1)) : await profileIsHdr(content, signal);
  return hdr ? { kind: 'refused', reason: 'unsupported-hdr' } : null;
}

/** Reads the chunks before the pixels, where all color information has to be. */
export async function recognizePng(
  bytes: PictureBytes,
  signal: AbortSignal
): Promise<RecognizedPicture> {
  let mastering = false;
  try {
    for (let offset = 8; ; ) {
      const header = await bytes.read(offset, 8);
      const length = header.getUint32(0);
      const type = text(header, 4, 4);
      if (type === 'IDAT' || type === 'IEND') break;
      const refusal = await colorRefusal(bytes, { type, start: offset + 8, length }, signal);
      if (refusal) return refusal;
      if (type === 'mDCV' || type === 'cLLI') mastering = true;
      offset += 12 + length;
    }
  } catch (cause) {
    if (!(cause instanceof DamagedPicture)) throw cause;
  }
  // HDR brightness limits without an HDR transfer contradict each other.
  return mastering ? { kind: 'refused', reason: 'unclear' } : { kind: 'sdr' };
}
