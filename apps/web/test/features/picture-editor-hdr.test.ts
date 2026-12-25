import { describe, expect, it } from 'vitest';
import type { RecognizedPicture } from '@/features/picture-editor';
import { capabilityTests } from '../helpers/tags';
import { canonical, policy, selectReady, setup, source } from './controlled-picture-editor';

const file = (name: string, type = 'image/png') => new File([name], name, { type });

const refusals: { name: string; picture: RecognizedPicture; message: string }[] = [
  { name: 'a PQ AVIF', picture: { kind: 'hdr', model: 'pq-avif' }, message: 'support HDR yet' },
  {
    name: 'an Android photo',
    picture: { kind: 'hdr', model: 'android-gain-map-jpeg' },
    message: 'support HDR yet',
  },
  {
    name: 'an HDR PNG',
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
    held.result.resolve({ kind: 'hdr', model: 'pq-avif' });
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
    held.result.resolve({ kind: 'hdr', model: 'pq-avif' });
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
    first.result.resolve({ kind: 'hdr', model: 'pq-avif' });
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
