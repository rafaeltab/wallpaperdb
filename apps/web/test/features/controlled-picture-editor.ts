import { expect } from 'vitest';
import {
  createPictureEditor,
  type LocalPictureSource,
  type PictureAsset,
  type PictureCommand,
  type PictureCrop,
  type PictureDecodedLimits,
  type PictureOpenResult,
  type PicturePolicy,
  type PictureSaveResult,
  type PictureSelectionPolicy,
} from '@/features/picture-editor';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export const policy: PicturePolicy = {
  temporaryInput: {
    models: ['pq-avif', 'hlg-avif', 'animated-pq-avif'],
    formats: ['image/avif'],
    maxBytes: 1000,
    maxPixels: 16777216,
    maxGainMapPixels: 50000000,
    animation: { maxFrames: 95, maxPixels: 25000000 },
  },
  acceptedSourceFormats: ['image/png', 'image/gif'],
  output: { width: 512, height: 512, mimeType: 'image/webp', colorSpace: 'srgb' },
  maxOutputBytes: 5242880,
  animation: { available: true, maxFrames: 10000 },
  encoding: { staticQuality: 85, animationQuality: 85 },
};
export const asset = { assetId: 'asset_picture', sourceSetRevision: '3' };
export const profile = {
  version: 1,
  asset,
  limits: { maxPixels: 20000000, maxDecodedBytes: 80000000 },
};

export function setup() {
  const opens: {
    file: File;
    policy: PictureSelectionPolicy;
    limits: PictureDecodedLimits;
    signal: AbortSignal;
    onLocalDecode?: () => void;
    result: ReturnType<typeof deferred<PictureOpenResult<Blob>>>;
  }[] = [];
  const previews = new Set<string>();
  let previewId = 0;
  let busy = false;
  const availabilityListeners = new Set<() => void>();
  const requests: {
    command: PictureCommand<Blob>;
    signal: AbortSignal;
    onCommit: () => void;
    result: ReturnType<typeof deferred<PictureSaveResult>>;
  }[] = [];
  const notices: string[] = [];
  const refreshes: ReturnType<
    typeof deferred<{ version: number; asset: PictureAsset | Promise<PictureAsset> }>
  >[] = [];
  let owner = {};
  const ownerListeners = new Set<() => void>();
  function setBusy(next: boolean, notify = true) {
    busy = next;
    if (notify) for (const listener of availabilityListeners) listener();
  }
  const editor = createPictureEditor<File, Blob>(profile, {
    createOperation: () => new AbortController(),
    ownership: {
      getIdentity: () => owner,
      subscribe(listener) {
        ownerListeners.add(listener);
        return () => {
          ownerListeners.delete(listener);
        };
      },
    },
    availability: {
      isBusy: () => busy,
      subscribe(listener) {
        availabilityListeners.add(listener);
        return () => {
          availabilityListeners.delete(listener);
        };
      },
    },
    save(command, { signal, onCommit }) {
      if (busy) throw new Error('Profile is busy');
      setBusy(true);
      const result = deferred<PictureSaveResult>();
      requests.push({ command, signal, onCommit, result });
      return result.promise.finally(() => setBusy(false));
    },
    notify(message) {
      notices.push(message);
    },
    refresh() {
      if (busy) throw new Error('Profile is busy');
      setBusy(true);
      const result = deferred<{ version: number; asset: PictureAsset | Promise<PictureAsset> }>();
      refreshes.push(result);
      return result.promise
        .then(({ version, asset }) => ({ version, asset: Promise.resolve(asset) }))
        .finally(() => setBusy(false));
    },
    openPicture(file, selectionPolicy, limits, signal, onLocalDecode) {
      const result = deferred<PictureOpenResult<Blob>>();
      opens.push({ file, policy: selectionPolicy, limits, signal, onLocalDecode, result });
      return result.promise;
    },
    previews: {
      create() {
        const url = `preview:${++previewId}`;
        previews.add(url);
        return url;
      },
      release(url) {
        previews.delete(url);
      },
    },
  });
  const deactivate = editor.activate();
  editor.open();
  return {
    editor,
    opens,
    previews,
    deactivate,
    requests,
    notices,
    setBusy,
    isBusy: () => busy,
    availabilityListeners,
    refreshes,
    ownerListeners,
    replaceOwner(notify = true) {
      owner = {};
      if (notify) for (const listener of ownerListeners) listener();
    },
  };
}

export function source() {
  let disposed = false;
  const encodes: {
    crop: PictureCrop;
    signal: AbortSignal;
    result: ReturnType<typeof deferred<Blob>>;
  }[] = [];
  const picture: LocalPictureSource<Blob> = {
    width: 800,
    height: 400,
    preview: new Blob(['preview']),
    process(crop, _policy, signal) {
      const result = deferred<Blob>();
      encodes.push({ crop, signal, result });
      return result.promise;
    },
    dispose() {
      disposed = true;
    },
  };
  return { picture, encodes, isDisposed: () => disposed };
}

export async function selectReady(context: ReturnType<typeof setup>) {
  const earlier = context.opens.length;
  const selected = context.editor.select(
    new File(['source'], 'portrait.png', { type: 'image/png' }),
    policy
  );
  const decoded = source();
  await expect.poll(() => context.opens.length).toBe(earlier + 1);
  context.opens[earlier].result.resolve({ ok: true, source: decoded.picture });
  await selected;
  return decoded;
}

export const canonical = new Blob(['processed'], { type: 'image/webp' });
