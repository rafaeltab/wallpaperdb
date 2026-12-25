import { type PictureBytes, text, UnclearRange } from './bytes';

export type HdrTransfer = 'pq' | 'hlg';

/** H.273 transfer characteristics: SMPTE ST 2084 and ARIB STD-B67. */
export function hdrTransfer(code: number): HdrTransfer | null {
  if (code === 16) return 'pq';
  return code === 18 ? 'hlg' : null;
}

/** The HDR transfer an ICC profile states in its `cicp` tag. */
export async function profileTransfer(
  bytes: PictureBytes,
  start = 0,
  size = bytes.size
): Promise<HdrTransfer | null> {
  if (size < 132) return null;
  const count = (await bytes.read(start + 128, 4)).getUint32(0);
  for (let index = 0; index < count && 144 + index * 12 <= size; index++) {
    const tag = await bytes.read(start + 132 + index * 12, 12);
    if (text(tag, 0, 4) !== 'cicp') continue;
    const offset = tag.getUint32(4);
    if (offset + 10 > size) throw new UnclearRange();
    // Type, reserved, primaries, transfer.
    return hdrTransfer((await bytes.read(start + offset, 10)).getUint8(9));
  }
  return null;
}
