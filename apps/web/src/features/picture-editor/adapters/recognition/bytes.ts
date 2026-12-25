/** The file ends early or a length in it points outside its container. */
export class DamagedPicture extends Error {}

/** The file states a range, but not one that can be understood. */
export class UnclearRange extends Error {}

export interface PictureBytes {
  readonly size: number;
  /** Fails with `DamagedPicture` when the range is not completely inside the file. */
  read(offset: number, length: number): Promise<DataView<ArrayBuffer>>;
}

const windowSize = 65536;

/** Reads small ranges of a file through one window, so a large file is never loaded whole. */
export function pictureBytes(file: Blob, signal: AbortSignal): PictureBytes {
  let window = new ArrayBuffer(0);
  let start = 0;
  return {
    size: file.size,
    async read(offset, length) {
      signal.throwIfAborted();
      if (offset + length > file.size) throw new DamagedPicture();
      if (offset < start || offset + length > start + window.byteLength) {
        window = await file.slice(offset, offset + Math.max(length, windowSize)).arrayBuffer();
        start = offset;
        signal.throwIfAborted();
      }
      return new DataView(window, offset - start, length);
    },
  };
}

export function text(view: DataView, offset = 0, length = view.byteLength - offset): string {
  let result = '';
  for (let index = 0; index < length; index++)
    result += String.fromCharCode(view.getUint8(offset + index));
  return result;
}
