import { describe, expect, it } from 'vitest';
import type {
  FramedPictureSource,
  HdrPictureModel,
  RecognizedPicture,
} from '@/features/picture-editor';
import { capabilityTests } from '../helpers/tags';
import { asset, canonical, policy, selectReady, setup, source } from './controlled-picture-editor';

const file = (name: string, type = 'image/png') => new File([name], name, { type });

const refusals: { name: string; picture: RecognizedPicture; message: string }[] = [
  {
    name: 'an Android photo',
    picture: { kind: 'hdr', model: 'android-gain-map-jpeg' },
    message: 'do not support this kind of HDR picture yet',
  },
  {
    name: 'an animated HLG AVIF or an HDR PNG',
    picture: { kind: 'refused', reason: 'unsupported-hdr' },
    message: 'This kind of HDR picture is not supported',
  },
  { name: 'a HEIC', picture: { kind: 'refused', reason: 'heic' }, message: 'HEIC pictures' },
  {
    name: 'damaged HDR metadata',
    picture: { kind: 'refused', reason: 'unclear' },
    message: 'Unable to tell whether this picture is HDR',
  },
];

describe('choosing a picture the editor refuses', capabilityTests, () => {
  it.each(refusals)('explains why it refuses $name and opens nothing', async (refused) => {
    const context = setup();
    const held = context.holdRecognition('hdr');
    // The format list names no AVIF or HEIC, which would hide the reason.
    const selecting = context.editor.select(file('hdr', 'image/unlisted'), policy);
    expect(context.editor.getSnapshot().processing).toBe(true);
    held.result.resolve(refused.picture);
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      open: true,
      processing: false,
      selection: null,
      error: null,
      refusal: expect.stringContaining(refused.message),
    });
    expect(context.decodes).toEqual([]);
    expect(context.requests).toEqual([]);
  });

  it('keeps an open edit exactly as it was, and still saves it', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const crop = { x: 300, y: 100, size: 200, zoom: 2, maxZoom: 6.25, lowResolution: false };
    context.editor.setCrop(crop);
    const { refusal: _, ...edit } = context.editor.getSnapshot();
    const held = context.holdRecognition('hdr');
    const selecting = context.editor.select(file('hdr'), policy);
    expect(context.editor.getSnapshot()).toEqual({ ...edit, refusal: null });
    held.result.resolve({ kind: 'hdr', model: 'android-gain-map-jpeg' });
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
    const held = context.holdRecognition('hdr');
    const selecting = context.editor.select(file('hdr'), policy);
    held.result.resolve({ kind: 'refused', reason: 'heic' });
    await selecting;
    expect(decoded.encodes[0].signal.aborted).toBe(false);
    expect(context.editor.getSnapshot().processing).toBe(true);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
  });

  it('forgets the refusal once an SDR picture is chosen', async () => {
    const context = setup();
    const held = context.holdRecognition('hdr');
    held.result.resolve({ kind: 'hdr', model: 'android-gain-map-jpeg' });
    await context.editor.select(file('hdr'), policy);
    await selectReady(context);
    expect(context.editor.getSnapshot()).toMatchObject({
      refusal: null,
      selection: { file: { name: 'portrait.png' }, crop: { zoom: 1 } },
    });
  });

  it('explains that a file could not be read', async () => {
    const context = setup();
    const held = context.holdRecognition('gone');
    held.result.reject(new Error('NotReadableError'));
    await context.editor.select(file('gone'), policy);
    expect(context.editor.getSnapshot()).toMatchObject({
      processing: false,
      selection: null,
      refusal: 'Unable to read this picture. Choose it again.',
    });
  });

  it('follows only the newest choice', async () => {
    const context = setup();
    const first = context.holdRecognition('first');
    const selecting = context.editor.select(file('first'), policy);
    await selectReady(context);
    expect(first.signal?.aborted).toBe(true);
    first.result.resolve({ kind: 'hdr', model: 'android-gain-map-jpeg' });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      refusal: null,
      selection: { file: { name: 'portrait.png' } },
    });
  });

  it.each(['cancel', 'close', 'owner'])('stops reading the file on %s', async (transition) => {
    const context = setup();
    const held = context.holdRecognition('sdr');
    const selecting = context.editor.select(file('sdr'), policy);
    if (transition === 'cancel') context.editor.cancel();
    if (transition === 'close') context.editor.close();
    if (transition === 'owner') context.replaceOwner();
    expect(held.signal?.aborted).toBe(true);
    held.result.resolve({ kind: 'sdr' });
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({ processing: false, selection: null });
    expect(context.decodes).toEqual([]);
  });

  it('withdraws a choice when the open edit is applied before it is recognized', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const held = context.holdRecognition('sdr');
    const selecting = context.editor.select(file('sdr'), policy);
    const applying = context.editor.apply(policy);
    expect(held.signal?.aborted).toBe(true);
    held.result.resolve({ kind: 'sdr' });
    await selecting;
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual(['Profile picture saved']);
    expect(context.decodes).toHaveLength(1);
  });

  it('says so when the Profile became busy before a choice could replace the edit', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const held = context.holdRecognition('sdr');
    const selecting = context.editor.select(file('sdr'), policy);
    context.setBusy(true);
    held.result.resolve({ kind: 'sdr' });
    await selecting;
    expect(context.decodes).toHaveLength(1);
    expect(context.editor.getSnapshot()).toMatchObject({
      selection: { source: decoded.picture },
      refusal: expect.stringContaining('Your Profile is busy'),
    });
  });

  it('replaces an open edit with the next SDR picture', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const selecting = context.editor.select(file('next.png'), policy);
    await expect.poll(() => context.decodes.length).toBe(2);
    expect(decoded.isDisposed()).toBe(true);
    context.decodes[1].result.resolve(source().picture);
    await selecting;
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
  function choose(
    context: ReturnType<typeof setup>,
    options = policy,
    model: HdrPictureModel = 'pq-avif'
  ) {
    const held = context.holdRecognition('hdr');
    held.result.resolve({ kind: 'hdr', model });
    return context.editor.select(original, options);
  }
  async function frame(context: ReturnType<typeof setup>) {
    const selecting = choose(context);
    await expect.poll(() => context.hdrDecodes.length).toBe(1);
    context.hdrDecodes[0].result.resolve(framed());
    await selecting;
  }

  it('saves the original with the framed region and never opens it as SDR', async () => {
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
    expect(context.decodes).toEqual([]);
  });

  it('frames an animated PQ picture for Asset too', async () => {
    const context = setup();
    const selecting = choose(context, policy, 'animated-pq-avif');
    await expect.poll(() => context.hdrDecodes.length).toBe(1);
    context.hdrDecodes[0].result.resolve(framed());
    await selecting;
    expect(context.editor.getSnapshot()).toMatchObject({
      refusal: null,
      selection: { source: { original }, crop: { x: 200, y: 0, size: 400 } },
    });
    expect(context.decodes).toEqual([]);
  });

  it('keeps a region at the edge inside the picture after rounding', async () => {
    const context = setup();
    const selecting = choose(context);
    await expect.poll(() => context.hdrDecodes.length).toBe(1);
    context.hdrDecodes[0].result.resolve({ ...framed(), width: 632, height: 448 });
    await selecting;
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
    const selecting = choose(context);
    await expect.poll(() => context.hdrDecodes.length).toBe(1);
    expect(context.editor.getSnapshot()).toEqual({ ...edit, refusal: null });
    context.hdrDecodes[0].result.reject(cause);
    await selecting;
    expect(context.editor.getSnapshot()).toEqual({
      ...edit,
      refusal: expect.stringContaining(message),
    });
    expect(decoded.isDisposed()).toBe(false);
  });

  it('refuses models and sizes outside the policy without decoding them', async () => {
    const context = setup();
    const { temporaryInput } = policy;
    await choose(context, { ...policy, temporaryInput: { ...temporaryInput, models: [] } });
    expect(context.editor.getSnapshot().refusal).toContain('do not support this kind of HDR');
    await choose(context, {
      ...policy,
      temporaryInput: { ...temporaryInput, maxBytes: original.size - 1 },
    });
    expect(context.editor.getSnapshot().refusal).toContain('larger than');
    expect(context.hdrDecodes).toEqual([]);
  });

  it('refuses an animated HDR picture without uploading it when only still HDR is admitted', async () => {
    const context = setup();
    const temporaryInput = { ...policy.temporaryInput, models: ['pq-avif', 'hlg-avif'] as const };
    await choose(context, { ...policy, temporaryInput }, 'animated-pq-avif');
    expect(context.editor.getSnapshot()).toMatchObject({
      selection: null,
      refusal:
        'Profile pictures do not support this kind of HDR picture yet. Choose another picture.',
    });
    expect(context.hdrDecodes).toEqual([]);
    expect(context.requests).toEqual([]);
  });

  it.each(['cancel', 'close', 'owner'])('drops a preview that arrives after %s', async (event) => {
    const context = setup();
    let disposed = false;
    const selecting = choose(context);
    await expect.poll(() => context.hdrDecodes.length).toBe(1);
    if (event === 'cancel') context.editor.cancel();
    if (event === 'close') context.editor.close();
    if (event === 'owner') context.replaceOwner();
    expect(context.hdrDecodes[0].signal.aborted).toBe(true);
    context.hdrDecodes[0].result.resolve(
      framed(() => {
        disposed = true;
      })
    );
    await selecting;
    expect(disposed).toBe(true);
    expect(context.editor.getSnapshot().selection).toBeNull();
    expect(context.previews.size).toBe(0);
  });
});
