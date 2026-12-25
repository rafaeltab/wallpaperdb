import { unclearPictureMessage } from '../index';
import { declaredGainMap } from './recognition/jpeg';

function isStandaloneJpegMarker(marker: number, entropy: boolean): boolean {
  return (marker === 0 && entropy) || marker === 1 || (marker >= 208 && marker <= 215);
}

/** Checks that a JPEG is complete, and that no gain map is declared after the metadata that
 * recognition reads. Uses one bounded byte window. */
export async function validateJpegColor(file: Blob, signal: AbortSignal): Promise<void> {
  const windowSize = 65536;
  let window = new Uint8Array();
  let windowOffset = 0;
  const invalid = () => new Error('Choose a valid JPEG picture.');
  async function read(offset: number, length: number) {
    signal.throwIfAborted();
    if (offset + length > file.size) throw invalid();
    if (offset < windowOffset || offset + length > windowOffset + window.length) {
      windowOffset = offset;
      window = new Uint8Array(await file.slice(offset, offset + windowSize).arrayBuffer());
      signal.throwIfAborted();
    }
    return window.subarray(offset - windowOffset, offset - windowOffset + length);
  }
  async function nextMarker(offset: number) {
    while (offset < file.size) {
      await read(offset, 1);
      const index = window.indexOf(255, offset - windowOffset);
      if (index !== -1) return windowOffset + index;
      offset = windowOffset + window.length;
    }
    throw invalid();
  }
  async function readSegmentEnd(marker: number, offset: number): Promise<number> {
    if (marker === 216 || marker === 0) throw invalid();
    const lengthBytes = await read(offset, 2);
    const length = lengthBytes[0] * 256 + lengthBytes[1];
    if (length < 2 || offset + length > file.size) throw invalid();
    if (marker === 225 || marker === 226) {
      const payload = await read(offset + 2, length - 2);
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      if (declaredGainMap(marker, view)) throw new Error(unclearPictureMessage);
    }
    return offset + length;
  }
  let offset = 2;
  let entropy = false;
  while (offset < file.size) {
    if (entropy) offset = await nextMarker(offset);
    const bytes = await read(offset, 2);
    if (bytes[0] !== 255) throw invalid();
    const marker = bytes[1];
    if (marker === 255) {
      offset++;
      continue;
    }
    offset += 2;
    if (marker === 217) return;
    if (isStandaloneJpegMarker(marker, entropy)) continue;
    offset = await readSegmentEnd(marker, offset);
    if (marker === 218) entropy = true;
  }
  throw invalid();
}
