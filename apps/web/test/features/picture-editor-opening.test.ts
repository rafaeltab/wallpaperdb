import { Blob as NativeBlob } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import { createPictureEditor } from '@/features/picture-editor';
import { openPicture } from '@/features/picture-editor/adapters/browser';
import { fixture } from '../fixtures/picture-containers';
import { capabilityTests } from '../helpers/tags';
import {
  asset,
  canonical,
  policy,
  profile,
  selectReady,
  setup,
  source,
} from './controlled-picture-editor';

const file = (name: string, type = 'image/png') => new File([name], name, { type });

describe('local source opening lifecycle', capabilityTests, () => {
  it('retains the pending selection for retry when cancelling an initial local decode', async () => {
    const context = setup();
    const pending = file('portrait.png');
    const selecting = context.editor.select(pending, policy);
    await expect.poll(() => context.opens.length).toBe(1);
    context.opens[0].onLocalDecode?.();
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: true,
      selection: { file: pending, source: null },
    });
    context.editor.cancel();
    expect(context.opens[0].signal.aborted).toBe(true);
    const obsolete = source();
    context.opens[0].result.resolve({ ok: true, source: obsolete.picture });
    await selecting;
    expect(obsolete.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: false,
      error: null,
      refusal: null,
      selection: { file: pending, source: null },
    });

    const retrying = context.editor.apply(policy);
    await expect.poll(() => context.opens.length).toBe(2);
    const decoded = source();
    context.opens[1].result.resolve({ ok: true, source: decoded.picture });
    await expect.poll(() => decoded.encodes.length).toBe(1);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await retrying;
  });

  it('drops a stale local open when a Profile refresh replaces the pending selection mid-decode', async () => {
    const context = setup();
    const first = await selectReady(context);
    const applying = context.editor.apply(policy);
    first.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({
      success: false,
      error: { message: 'Conflict', versionConflict: true },
    });
    await expect.poll(() => context.refreshes.length).toBe(1);
    context.refreshes[0].reject(new Error('Offline'));
    await applying;

    const selecting = context.editor.select(file('replacement.png'), policy);
    await expect.poll(() => context.opens.length).toBe(2);
    context.opens[1].onLocalDecode?.();
    expect(context.editor.getSnapshot().selection?.expectedVersion).toBeNull();

    const refreshedAsset = { assetId: 'asset_refreshed', sourceSetRevision: '9' };
    const refreshing = context.editor.refresh();
    await expect.poll(() => context.refreshes.length).toBe(2);
    context.refreshes[1].resolve({ version: 9, asset: refreshedAsset });
    await refreshing;

    const stale = source();
    context.opens[1].result.resolve({ ok: true, source: stale.picture });
    await selecting;
    expect(stale.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot().selection).toMatchObject({
      expectedVersion: 9,
      asset: refreshedAsset,
    });
  });

  it('shows a single retryable error without a second refusal when reading fails mid-validation', async () => {
    vi.stubGlobal('Blob', NativeBlob);
    try {
      const jpeg = await fixture('profile-jpeg-colors/profile-sdr.jpg');
      const padded = Buffer.concat([
        jpeg.subarray(0, -2),
        Buffer.alloc(128 * 1024, 1),
        jpeg.subarray(-2),
      ]);
      class MidReadFailingFile extends Blob {
        readonly name = 'broken.jpg';
        override slice(start = 0, end = this.size, type = '') {
          if (start >= 65536) {
            return {
              arrayBuffer: () => Promise.reject(new Error('NotReadableError')),
            } as unknown as Blob;
          }
          return super.slice(start, end, type);
        }
      }
      const owner = {};
      const editor = createPictureEditor<MidReadFailingFile, Blob>(profile, {
        createOperation: () => new AbortController(),
        ownership: { getIdentity: () => owner, subscribe: () => () => {} },
        availability: { isBusy: () => false, subscribe: () => () => {} },
        save: async () => ({ success: true }),
        refresh: async () => ({ version: 1, asset: Promise.resolve(asset) }),
        notify: () => {},
        openPicture,
        previews: { create: () => 'preview:1', release: () => {} },
      });
      const deactivate = editor.activate();
      editor.open();
      try {
        await editor.select(new MidReadFailingFile([padded], { type: 'image/jpeg' }), {
          ...policy,
          acceptedSourceFormats: ['image/jpeg'],
        });
        expect(editor.getSnapshot()).toMatchObject({
          error: 'Unable to read this picture. Choose it again.',
          refusal: null,
          selection: { source: null },
        });
      } finally {
        deactivate();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
