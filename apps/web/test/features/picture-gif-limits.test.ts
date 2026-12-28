import { Blob as NativeBlob } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  initialPictureCrop,
  type LocalPictureSource,
  type PictureDecodedLimits,
  type PictureEncodingPolicy,
} from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import { picturePolicy } from '../fixtures/picture-policy';
import { drivenAdapterUnitTests } from '../helpers/tags';

async function openLocal(
  file: Blob,
  signal: AbortSignal,
  limits?: PictureDecodedLimits
): Promise<LocalPictureSource<Blob>> {
  const result = await openPicture(file, picturePolicy, limits, signal);
  if (!result.ok || !('process' in result.source)) throw new Error('Expected local source');
  return result.source;
}

const resolvedLimits = { maxPixels: 20_000_000, maxDecodedBytes: 80_000_000 };

it.each([
  {
    name: 'canvas and indices',
    hex: '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
    budget: 1048584,
    accepted: false,
  },
  {
    name: 'canvas and indices',
    hex: '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
    budget: 1048585,
    accepted: true,
  },
  {
    name: 'restore previous',
    hex: '47494638396101000100800000000000ffffff21f9040c0a0000002c00000000010001000002024401003b',
    budget: 1048588,
    accepted: false,
  },
  {
    name: 'restore previous',
    hex: '47494638396101000100800000000000ffffff21f9040c0a0000002c00000000010001000002024401003b',
    budget: 1048589,
    accepted: true,
  },
  {
    name: 'partial restore',
    hex: '47494638396102000100800100ff000000ff0021f9040c010000002c00000000010001000002024401003b',
    budget: 1048596,
    accepted: false,
  },
  {
    name: 'partial restore',
    hex: '47494638396102000100800100ff000000ff0021f9040c010000002c00000000010001000002024401003b',
    budget: 1048597,
    accepted: true,
  },
])(
  'accounts for decoder, source and output buffers for $name at $budget bytes',
  drivenAdapterUnitTests,
  async ({ hex, budget, accepted }) => {
    const encoded = new Blob(
      [await readFile(new URL('../fixtures/profile-canonical.webp', import.meta.url))],
      { type: 'image/webp' }
    );
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ putImageData() {}, clearRect() {}, drawImage() {} }),
        toBlob: (callback: (blob: Blob) => void) => callback(encoded),
      }),
    });
    const source = await openLocal(
      new Blob([Buffer.from(hex, 'hex')], { type: 'image/gif' }),
      new AbortController().signal,
      { maxPixels: 2, maxDecodedBytes: budget }
    );
    try {
      const processed = source.process(
        initialPictureCrop(source),
        {
          output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
          maxOutputBytes: 5242880,
          animation: { available: true, maxFrames: 10000 },
          encoding: { staticQuality: 85, animationQuality: 85 },
        },
        new AbortController().signal
      );
      if (accepted)
        await expect(processed).resolves.toMatchObject({ type: 'image/webp', size: encoded.size });
      else await expect(processed).rejects.toThrow('decoded byte limit');
    } finally {
      source.dispose();
    }
  }
);

it(
  'rejects combined canvas backing stores before allocating native canvases',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('Worker', undefined);
    const allocate = vi.fn(() => {
      throw new Error('Allocated a native canvas.');
    });
    vi.stubGlobal('document', { createElement: allocate });
    const bytes = Buffer.from(
      '47494638396102000100800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    const source = await openLocal(
      new Blob([bytes], { type: 'image/gif' }),
      new AbortController().signal,
      { maxPixels: 2, maxDecodedBytes: 1048591 }
    );
    try {
      await expect(
        source.process(
          initialPictureCrop(source),
          {
            output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
            maxOutputBytes: 5242880,
            animation: { available: true, maxFrames: 10000 },
            encoding: { staticQuality: 85, animationQuality: 85 },
          },
          new AbortController().signal
        )
      ).rejects.toThrow('decoded byte limit');
      expect(allocate).not.toHaveBeenCalled();
    } finally {
      source.dispose();
    }
  }
);

beforeEach(() => vi.stubGlobal('Blob', NativeBlob));
afterEach(() => vi.unstubAllGlobals());

it(
  'does not start a native GIF frame encode after cancellation',
  drivenAdapterUnitTests,
  async () => {
    const operation = new AbortController();
    const encode = vi.fn();
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          putImageData() {},
          clearRect() {},
          drawImage: () => queueMicrotask(() => operation.abort()),
        }),
        toBlob(callback: (value: Blob) => void) {
          encode(operation.signal.aborted);
          callback(new Blob(['frame'], { type: 'image/webp' }));
        },
      }),
    });
    const bytes = Buffer.from(
      '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    const source = await openLocal(
      new Blob([bytes], { type: 'image/gif' }),
      operation.signal,
      resolvedLimits
    );
    try {
      await expect(
        source.process(
          initialPictureCrop(source),
          {
            output: { width: 1, height: 1, mimeType: 'image/webp', colorSpace: 'srgb' },
            maxOutputBytes: 5242880,
            animation: { available: true, maxFrames: 10000 },
            encoding: { staticQuality: 85, animationQuality: 85 },
          },
          operation.signal
        )
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(operation.signal.aborted).toBe(true);
      expect(encode).not.toHaveBeenCalledWith(true);
    } finally {
      source.dispose();
    }
  }
);

it(
  'requires resolved GIF limits before copying source bytes or allocating a canvas',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('Worker', undefined);
    const allocate = vi.fn(() => {
      throw new Error('Allocated a GIF canvas.');
    });
    vi.stubGlobal('document', { createElement: allocate });
    const copy = vi.fn();
    class Source extends Blob {
      arrayBuffer() {
        copy();
        return super.arrayBuffer();
      }
    }
    const bytes = Buffer.from(
      '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    await expect(
      openPicture(
        new Source([bytes], { type: 'image/gif' }),
        picturePolicy,
        undefined,
        new AbortController().signal
      )
    ).rejects.toThrow('resource limits');
    expect(copy).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  }
);

it(
  'rejects GIF sources above 50 MiB before copying their compressed bytes',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('Worker', undefined);
    const allocate = vi.fn();
    vi.stubGlobal('document', { createElement: allocate });
    const copy = vi.fn(async () => {
      throw new Error('Copied oversized GIF.');
    });
    class OversizedGif extends Blob {
      get size() {
        return 50 * 1024 * 1024 + 1;
      }
      arrayBuffer() {
        return copy();
      }
    }
    const file = new OversizedGif(['GIF89a'], { type: 'image/gif' });
    await expect(
      openPicture(file, picturePolicy, resolvedLimits, new AbortController().signal)
    ).rejects.toThrow('50 MiB');
    expect(copy).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  }
);

it(
  'accepts a GIF source at 50 MiB before processing instead of applying the 5 MiB upload bound',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('Worker', undefined);
    const allocate = vi.fn(() => {
      throw new Error('Admitted source to canvas.');
    });
    vi.stubGlobal('document', { createElement: allocate });
    const bytes = Buffer.from(
      '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    const copy = vi.fn(async () => Uint8Array.from(bytes).buffer);
    class LargeGif extends Blob {
      get size() {
        return 50 * 1024 * 1024;
      }
      arrayBuffer() {
        return copy();
      }
    }
    const source = await openLocal(
      new LargeGif([bytes], { type: 'image/gif' }),
      new AbortController().signal,
      resolvedLimits
    );
    expect(source.preview.type).toBe('image/gif');
    source.dispose();
    expect(copy).toHaveBeenCalledOnce();
    expect(allocate).not.toHaveBeenCalled();
  }
);

it.each([false, true])(
  'uses the quality of the final GIF classification, looping=%s',
  drivenAdapterUnitTests,
  async (looping) => {
    const encoded = new Blob(
      [await readFile(new URL('../fixtures/profile-canonical.webp', import.meta.url))],
      { type: 'image/webp' }
    );
    const qualities: number[] = [];
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          putImageData() {},
          clearRect() {},
          drawImage() {},
          imageSmoothingQuality: 'low',
        }),
        toBlob(callback: (value: Blob) => void, type: string, quality: number) {
          if (type === 'image/webp') qualities.push(quality);
          callback(type === 'image/png' ? new Blob(['preview'], { type }) : encoded);
        },
      }),
    });
    const bytes = Buffer.concat([
      Buffer.from('47494638396101000100800000000000ffffff', 'hex'),
      ...(looping ? [Buffer.from('21ff0b4e45545343415045322e300301000000', 'hex')] : []),
      Buffer.from('2c00000000010001000002024401003b', 'hex'),
    ]);
    const picture = await openLocal(
      new Blob([bytes], { type: 'image/gif' }),
      new AbortController().signal,
      resolvedLimits
    );
    const policy: PictureEncodingPolicy = {
      output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
      maxOutputBytes: 5242880,
      animation: { available: true, maxFrames: 10000 },
      encoding: { staticQuality: 91, animationQuality: 63 },
    };
    const result = await picture.process(
      initialPictureCrop(picture),
      policy,
      new AbortController().signal
    );
    expect(qualities.at(-1)).toBe(looping ? 0.63 : 0.91);
    expect(Buffer.from(await result.arrayBuffer()).includes(Buffer.from('ANIM'))).toBe(looping);
    picture.dispose();
  }
);

it(
  'rejects excessive GIF logical dimensions before the fallback creates a canvas',
  drivenAdapterUnitTests,
  async () => {
    const allocate = vi.fn(() => {
      throw new Error('Reached canvas allocation.');
    });
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('document', { createElement: allocate });
    const bytes = Buffer.from(
      '47494638396102000200800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    await expect(
      openPicture(
        new Blob([bytes], { type: 'image/gif' }),
        picturePolicy,
        { maxPixels: 3, maxDecodedBytes: 100 },
        new AbortController().signal
      )
    ).rejects.toThrow('pixel limit');
    expect(allocate).not.toHaveBeenCalled();
  }
);

it(
  'rejects excessive output frames before the fallback encodes any frame',
  drivenAdapterUnitTests,
  async () => {
    const encoded = new Blob(
      [await readFile(new URL('../fixtures/profile-canonical.webp', import.meta.url))],
      { type: 'image/webp' }
    );
    const encode = vi.fn();
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('ImageData', class {});
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({
          putImageData() {},
          clearRect() {},
          drawImage() {},
          imageSmoothingQuality: 'low',
        }),
        toBlob(callback: (value: Blob) => void, type: string) {
          if (type === 'image/webp') encode();
          callback(type === 'image/png' ? new Blob(['preview'], { type }) : encoded);
        },
      }),
    });
    const bytes = Buffer.from(
      '47494638396101000100800000000000ffffff2c00000000010001000002024401002c00000000010001000002024401003b',
      'hex'
    );
    const picture = await openLocal(
      new Blob([bytes], { type: 'image/gif' }),
      new AbortController().signal,
      {
        maxPixels: 1,
        maxDecodedBytes: 512 * 512 * 4 + 9,
      }
    );
    const policy: PictureEncodingPolicy = {
      output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
      maxOutputBytes: 4096,
      animation: { available: true, maxFrames: 10000 },
      encoding: { staticQuality: 85, animationQuality: 85 },
    };
    await expect(
      picture.process(initialPictureCrop(picture), policy, new AbortController().signal)
    ).rejects.toThrow('decoded byte limit');
    expect(encode).not.toHaveBeenCalled();
    picture.dispose();
  }
);

it(
  'passes the advertised GIF limits to worker preview and processing',
  drivenAdapterUnitTests,
  async () => {
    const encoded = new Blob(
      [await readFile(new URL('../fixtures/profile-canonical.webp', import.meta.url))],
      { type: 'image/webp' }
    );
    const jobs: unknown[] = [];
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal(
      'Worker',
      class {
        onmessage?: (event: { data: unknown }) => void;
        postMessage(job: { action: string }) {
          jobs.push(job);
          queueMicrotask(() =>
            this.onmessage?.({
              data: {
                ok: true,
                width: 1,
                height: 1,
                blob:
                  job.action === 'preview' ? new Blob(['preview'], { type: 'image/png' }) : encoded,
              },
            })
          );
        }
        terminate() {}
      }
    );
    const bytes = Buffer.from(
      '47494638396101000100800000000000ffffff2c00000000010001000002024401003b',
      'hex'
    );
    const limits = { maxPixels: 9, maxDecodedBytes: 36 };
    const picture = await openLocal(
      new Blob([bytes], { type: 'image/gif' }),
      new AbortController().signal,
      limits
    );
    const policy: PictureEncodingPolicy = {
      output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
      maxOutputBytes: 5242880,
      animation: { available: true, maxFrames: 10000 },
      encoding: { staticQuality: 85, animationQuality: 85 },
    };
    await picture.process(initialPictureCrop(picture), policy, new AbortController().signal);
    expect(jobs).toEqual([
      expect.objectContaining({ action: 'preview', limits }),
      expect.objectContaining({ action: 'process', limits }),
    ]);
    picture.dispose();
  }
);
