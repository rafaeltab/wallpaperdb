import { describe, expect, it } from 'vitest';
import type { FramedPictureSource } from '@/features/picture-editor';
import { capabilityTests } from '../helpers/tags';
import { asset, canonical, policy, selectReady, setup, source } from './controlled-picture-editor';

const file = (name: string, type = 'image/png') => new File([name], name, { type });

describe('choosing a picture the editor refuses', capabilityTests, () => {
  it('shows the refusal and opens nothing', async () => {
    const context = setup();
    const selecting = context.editor.select(file('hdr', 'image/unlisted'), policy);
    expect(context.editor.getSnapshot().processing).toBe(true);
    context.opens[0].result.resolve({
      ok: false,
      refusal: 'This kind of HDR picture is not supported. Choose another picture.',
    });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      open: true,
      processing: false,
      selection: null,
      error: null,
      refusal: expect.stringContaining('This kind of HDR picture is not supported'),
    });
    expect(context.requests).toEqual([]);
  });

  it('preserves retryable local errors across apply retries and clears non-retryable ones', async () => {
    const context = setup();
    const invalid = file('invalid.png');
    const selecting = context.editor.select(invalid, policy);
    await expect.poll(() => context.opens.length).toBe(1);
    context.opens[0].result.resolve({
      ok: false,
      error: 'Choose a valid PNG picture.',
      retryable: true,
    });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      error: 'Choose a valid PNG picture.',
      refusal: null,
      selection: { file: invalid, source: null },
    });

    const firstRetry = context.editor.apply(policy);
    await expect.poll(() => context.opens.length).toBe(2);
    context.opens[1].result.resolve({
      ok: false,
      error: 'Still invalid PNG.',
      retryable: true,
    });
    await firstRetry;
    expect(context.editor.getSnapshot()).toMatchObject({
      error: 'Still invalid PNG.',
      refusal: null,
      selection: { file: invalid, source: null },
    });

    const secondRetry = context.editor.apply(policy);
    await expect.poll(() => context.opens.length).toBe(3);
    context.opens[2].result.resolve({
      ok: false,
      refusal: 'HEIC pictures are not supported.',
    });
    await secondRetry;
    expect(context.editor.getSnapshot()).toMatchObject({
      error: null,
      refusal: 'HEIC pictures are not supported.',
      selection: null,
    });
  });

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

  it('clears the open edit and shows processing as soon as an SDR replacement begins decoding', async () => {
    const context = setup();
    const first = await selectReady(context);
    const next = file('next.png');
    const selecting = context.editor.select(next, policy);
    await expect.poll(() => context.opens.length).toBe(2);
    expect(first.isDisposed()).toBe(false);
    expect(context.editor.getSnapshot().processing).toBe(false);

    context.opens[1].onLocalDecode?.();
    expect(first.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: true,
      selection: { file: next, source: null },
      error: null,
      refusal: null,
    });

    const decoded = source();
    context.opens[1].result.resolve({ ok: true, source: decoded.picture });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: false,
      selection: { file: next, source: decoded.picture },
    });
  });

  it('refuses an SDR replacement when the Profile becomes busy before local decoding starts', async () => {
    const context = setup();
    const first = await selectReady(context);
    const selecting = context.editor.select(file('next.png'), policy);
    await expect.poll(() => context.opens.length).toBe(2);
    context.setBusy(true);
    context.opens[1].onLocalDecode?.();
    expect(context.opens[1].signal.aborted).toBe(true);
    expect(first.isDisposed()).toBe(false);
    const obsolete = source();
    context.opens[1].result.resolve({ ok: true, source: obsolete.picture });
    await selecting;
    expect(obsolete.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({
      selection: { source: first.picture },
      refusal: expect.stringContaining('Your Profile is busy'),
    });
  });

  it('routes unsupported file types to error and clears any open edit', async () => {
    const context = setup();
    const first = await selectReady(context);
    const selecting = context.editor.select(file('vector.svg', 'image/svg+xml'), policy);
    await expect.poll(() => context.opens.length).toBe(2);
    context.opens[1].result.resolve({ ok: false, error: 'Choose a PNG or GIF picture.' });
    await selecting;
    expect(first.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({
      selection: null,
      error: 'Choose a PNG or GIF picture.',
      refusal: null,
    });
  });

  it.each([
    {
      name: 'unsupported file type',
      result: { ok: false as const, error: 'Choose a PNG or GIF picture.' },
    },
    {
      name: 'invalid container',
      result: { ok: false as const, error: 'Choose a valid PNG picture.', retryable: true },
    },
  ])(
    'preserves the open edit with a busy refusal when Profile becomes busy before a $name error',
    async ({ result }) => {
      const context = setup();
      const first = await selectReady(context);
      const selecting = context.editor.select(file('bad.png'), policy);
      await expect.poll(() => context.opens.length).toBe(2);
      context.setBusy(true);
      context.opens[1].result.resolve(result);
      await selecting;
      expect(first.isDisposed()).toBe(false);
      expect(context.editor.getSnapshot()).toMatchObject({
        selection: { source: first.picture },
        error: null,
        refusal: expect.stringContaining('Your Profile is busy'),
      });
    }
  );

  it('captures the latest Profile version and asset after inspection instead of before it', async () => {
    const context = setup();
    const nextAsset = { assetId: 'asset_newer', sourceSetRevision: '9' };
    const selecting = context.editor.select(file('portrait.png'), policy);
    await expect.poll(() => context.opens.length).toBe(1);
    context.editor.receiveProfile({
      version: 9,
      asset: nextAsset,
      limits: { maxPixels: 20000000, maxDecodedBytes: 80000000 },
    });
    context.opens[0].onLocalDecode?.();
    // A second callback for the same open is a no-op and does not re-capture later updates.
    context.editor.receiveProfile({
      version: 10,
      asset: { assetId: 'asset_ignored', sourceSetRevision: '10' },
      limits: { maxPixels: 20000000, maxDecodedBytes: 80000000 },
    });
    context.opens[0].onLocalDecode?.();
    context.opens[0].result.resolve({ ok: true, source: source().picture });
    await selecting;
    expect(context.editor.getSnapshot().selection).toMatchObject({
      expectedVersion: 9,
      asset: nextAsset,
    });
  });

  it('keeps an open edit exactly as it was, and still saves it', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const crop = { x: 300, y: 100, size: 200, zoom: 2, maxZoom: 6.25, lowResolution: false };
    context.editor.setCrop(crop);
    const { refusal: _, ...edit } = context.editor.getSnapshot();
    const selecting = context.editor.select(file('hdr'), policy);
    expect(context.editor.getSnapshot()).toEqual({ ...edit, refusal: null });
    context.opens[1].result.resolve({
      ok: false,
      refusal: 'Profile pictures do not support this kind of HDR picture yet.',
    });
    await selecting;
    expect(context.editor.getSnapshot()).toEqual({ ...edit, refusal: expect.any(String) });
    expect(decoded.isDisposed()).toBe(false);
    expect(context.previews.size).toBe(1);
    const applying = context.editor.apply(policy);
    expect(context.editor.getSnapshot().refusal).toBeNull();
    expect(decoded.encodes[0].crop).toEqual(crop);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual(['Profile picture saved']);
  });

  it('leaves processing of the open edit running', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const applying = context.editor.apply(policy);
    const selecting = context.editor.select(file('hdr'), policy);
    context.opens[1].result.resolve({
      ok: false,
      refusal: 'HEIC pictures are not supported. Choose another picture.',
    });
    await selecting;
    expect(decoded.encodes[0].signal.aborted).toBe(false);
    expect(context.editor.getSnapshot().processing).toBe(true);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
  });

  it('forgets the refusal once an accepted picture is chosen', async () => {
    const context = setup();
    const refused = context.editor.select(file('hdr'), policy);
    context.opens[0].result.resolve({ ok: false, refusal: 'Unsupported HDR.' });
    await refused;
    await selectReady(context);
    expect(context.editor.getSnapshot()).toMatchObject({
      refusal: null,
      selection: { file: { name: 'portrait.png' }, crop: { zoom: 1 } },
    });
  });

  it('follows only the newest choice', async () => {
    const context = setup();
    const selecting = context.editor.select(file('first'), policy);
    const first = context.opens[0];
    await selectReady(context);
    expect(first.signal.aborted).toBe(true);
    first.result.resolve({ ok: false, refusal: 'Late refusal.' });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      refusal: null,
      selection: { file: { name: 'portrait.png' } },
    });
  });

  it.each(['cancel', 'close', 'owner'])('stops opening the file on %s', async (transition) => {
    const context = setup();
    const selecting = context.editor.select(file('sdr'), policy);
    const pending = context.opens[0];
    if (transition === 'cancel') context.editor.cancel();
    if (transition === 'close') context.editor.close();
    if (transition === 'owner') context.replaceOwner();
    expect(pending.signal.aborted).toBe(true);
    const obsolete = source();
    pending.result.resolve({ ok: true, source: obsolete.picture });
    await selecting;
    expect(obsolete.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({ processing: false, selection: null });
  });

  it('withdraws a choice when the open edit is applied before it opens', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const selecting = context.editor.select(file('sdr'), policy);
    const pending = context.opens[1];
    const applying = context.editor.apply(policy);
    expect(pending.signal.aborted).toBe(true);
    const obsolete = source();
    pending.result.resolve({ ok: true, source: obsolete.picture });
    await selecting;
    expect(obsolete.isDisposed()).toBe(true);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual(['Profile picture saved']);
  });

  it('says so when the Profile became busy before a choice could replace the edit', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const selecting = context.editor.select(file('sdr'), policy);
    context.setBusy(true);
    const replacement = source();
    context.opens[1].result.resolve({ ok: true, source: replacement.picture });
    await selecting;
    expect(replacement.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot()).toMatchObject({
      selection: { source: decoded.picture },
      refusal: expect.stringContaining('Your Profile is busy'),
    });
  });

  it('replaces an open edit with the next picture once it opens', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const selecting = context.editor.select(file('next.png'), policy);
    expect(decoded.isDisposed()).toBe(false);
    context.opens[1].result.resolve({ ok: true, source: source().picture });
    await selecting;
    expect(decoded.isDisposed()).toBe(true);
    expect(context.editor.getSnapshot().selection?.file.name).toBe('next.png');
  });
});

describe('framing an HDR picture that Asset crops', capabilityTests, () => {
  const original = file('hdr', 'image/avif');
  /** 800 x 400, so the first crop is the middle 400 x 400. */
  const framed = (dispose = () => {}): FramedPictureSource<Blob> => ({
    width: 800,
    height: 400,
    preview: new Blob(['preview']),
    original,
    dispose,
  });
  async function frame(context: ReturnType<typeof setup>, next = framed()) {
    const selecting = context.editor.select(original, policy);
    await expect.poll(() => context.opens.length).toBe(1);
    context.opens[0].result.resolve({ ok: true, source: next });
    await selecting;
  }

  it('saves the original with the framed region without local encoding', async () => {
    const context = setup();
    await frame(context);
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: false,
      refusal: null,
      error: null,
      selection: { asset, crop: { x: 200, y: 0, size: 400 } },
    });
    context.editor.setCrop({
      x: 600,
      y: 100,
      size: 200,
      zoom: 2,
      maxZoom: 6.25,
      lowResolution: false,
    });
    const applying = context.editor.apply(policy);
    await expect.poll(() => context.requests.length).toBe(1);
    expect(context.requests[0].command).toEqual({
      action: 'upload',
      picture: original,
      region: { x: 0.75, y: 0.25, width: 0.25, height: 0.5 },
      expectedVersion: 1,
      asset,
    });
    context.requests[0].result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual(['Profile picture saved']);
  });

  it('keeps a region at the edge inside the picture after rounding', async () => {
    const context = setup();
    await frame(context, { ...framed(), width: 632, height: 448 });
    // These fractions add up to more than one before the correction.
    const size = 448 / 3.739999999999964;
    const edge = { x: 632 - size, y: 448 - size, size };
    context.editor.setCrop({ ...edge, zoom: 3.74, maxZoom: 7, lowResolution: false });
    const applying = context.editor.apply(policy);
    await expect.poll(() => context.requests.length).toBe(1);
    const { command } = context.requests[0];
    const region = command.action === 'upload' ? command.region : undefined;
    expect((region?.x ?? 2) + (region?.width ?? 2)).toBe(1);
    expect((region?.y ?? 2) + (region?.height ?? 2)).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
  });

  it('keeps the edit when saving fails, and saves it again', async () => {
    const context = setup();
    await frame(context);
    const edit = context.editor.getSnapshot().selection;
    const applying = context.editor.apply(policy);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: false, error: { message: 'Busy' } });
    await applying;
    expect(context.editor.getSnapshot()).toMatchObject({ error: 'Busy', selection: edit });
    const retrying = context.editor.apply(policy);
    await expect.poll(() => context.requests.length).toBe(2);
    expect(context.requests[1].command).toEqual(context.requests[0].command);
    context.requests[1].result.resolve({ success: true });
    await retrying;
  });

  it.each([
    { cause: new Error('This browser cannot show a preview.'), message: 'cannot show a preview' },
    { cause: new Error(), message: 'Unable to open this picture' },
  ])('keeps the open edit when the new picture fails: $message', async ({ cause, message }) => {
    const context = setup();
    const decoded = await selectReady(context);
    const { refusal: _, ...edit } = context.editor.getSnapshot();
    const selecting = context.editor.select(original, policy);
    expect(context.editor.getSnapshot()).toEqual({ ...edit, refusal: null });
    context.opens[1].result.reject(cause);
    await selecting;
    expect(context.editor.getSnapshot()).toEqual({
      ...edit,
      refusal: expect.stringContaining(message),
    });
    expect(decoded.isDisposed()).toBe(false);
  });

  it.each(['cancel', 'close', 'owner'])('drops a preview that arrives after %s', async (event) => {
    const context = setup();
    let disposed = false;
    const selecting = context.editor.select(original, policy);
    await expect.poll(() => context.opens.length).toBe(1);
    if (event === 'cancel') context.editor.cancel();
    if (event === 'close') context.editor.close();
    if (event === 'owner') context.replaceOwner();
    expect(context.opens[0].signal.aborted).toBe(true);
    context.opens[0].result.resolve({
      ok: true,
      source: framed(() => {
        disposed = true;
      }),
    });
    await selecting;
    expect(disposed).toBe(true);
    expect(context.editor.getSnapshot().selection).toBeNull();
    expect(context.previews.size).toBe(0);
  });
});
