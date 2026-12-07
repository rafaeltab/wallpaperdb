import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { PictureJob, PictureJobResult } from './protocol';
import { drivenAdapterUnitTests } from '../../../../test/helpers/tags';

let reply: (result: PictureJobResult) => void;
const postMessage = vi.fn((result: PictureJobResult) => reply(result));
const scope = Object.assign(new EventTarget(), { postMessage });
const close = vi.fn();
const decode = vi.fn(async () => ({ width: 120, height: 80, close }));
const encode = vi.fn(async () => new Blob(['preview'], { type: 'image/png' }));

class TestOffscreenCanvas {
  width: number;
  height: number;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }

  getContext() {
    return { drawImage: vi.fn() };
  }

  convertToBlob = encode;
}

beforeAll(async () => {
  vi.stubGlobal('self', scope);
  try {
    await import('./worker');
  } finally {
    vi.unstubAllGlobals();
  }
});

beforeEach(() => {
  vi.stubGlobal('self', scope);
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('OffscreenCanvas', TestOffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function preview() {
  const file = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]);
  return new Promise<PictureJobResult>((resolve) => {
    reply = resolve;
    scope.dispatchEvent(
      new MessageEvent('message', { data: { action: 'preview', file } satisfies PictureJob })
    );
  });
}

it('replies with a preview and closes the decoded bitmap', drivenAdapterUnitTests, async () => {
  const result = await preview();
  expect(result).toMatchObject({ ok: true, width: 120, height: 80 });
  if (!result.ok) throw new Error(result.message);
  expect(result.blob.type).toBe('image/png');
  await expect(result.blob.text()).resolves.toBe('preview');
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

it(
  'reports a native encode failure and still closes the decoded bitmap',
  drivenAdapterUnitTests,
  async () => {
    encode.mockRejectedValueOnce(new Error('Preview encoding failed.'));
    await expect(preview()).resolves.toEqual({ ok: false, message: 'Preview encoding failed.' });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  }
);

it(
  'signals that processing is unsupported when OffscreenCanvas is missing',
  drivenAdapterUnitTests,
  async () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    await expect(preview()).resolves.toEqual({
      ok: false,
      message: 'Worker image processing is unavailable.',
      unsupported: true,
    });
    expect(decode).not.toHaveBeenCalled();
  }
);
