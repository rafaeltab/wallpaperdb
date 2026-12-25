import { describe, expect, it } from 'vitest';
import { capabilityTests } from '../helpers/tags';
import { asset, canonical, policy, profile, selectReady, setup } from './controlled-picture-editor';

async function saving(context: ReturnType<typeof setup>) {
  const decoded = await selectReady(context);
  const applying = context.editor.apply(policy);
  decoded.encodes[0].result.resolve(canonical);
  await expect.poll(() => context.requests.length).toBe(1);
  return { decoded, applying, request: context.requests[0] };
}

describe('a picture save in progress', capabilityTests, () => {
  it('cancels a save that has not committed and keeps the edit for another try', async () => {
    const context = setup();
    const { decoded, applying, request } = await saving(context);
    expect(context.editor.getSnapshot().saveCancellable).toBe(true);
    context.editor.cancel();
    expect(request.signal.aborted).toBe(true);
    expect(context.editor.getSnapshot().saveCancellable).toBe(false);
    request.result.resolve({ success: false, cancelled: true });
    await applying;
    expect(context.notices).toEqual([]);
    expect(context.editor.getSnapshot()).toMatchObject({
      open: true,
      error: null,
      recovery: null,
      selection: { expectedVersion: 1, asset },
    });
    const retrying = context.editor.apply(policy);
    decoded.encodes[1].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(2);
    expect(context.requests[1].signal.aborted).toBe(false);
    context.requests[1].result.resolve({ success: true });
    await retrying;
    expect(context.notices).toEqual(['Profile picture saved']);
  });

  it('cannot cancel a save once it may have become the saved picture', async () => {
    const context = setup();
    const { applying, request } = await saving(context);
    request.onCommit();
    expect(context.editor.getSnapshot().saveCancellable).toBe(false);
    context.editor.cancel();
    expect(request.signal.aborted).toBe(false);
    request.result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual(['Profile picture saved']);
  });

  it('lets a save finish when its editor closes', async () => {
    const context = setup();
    const { applying, request } = await saving(context);
    context.editor.close();
    context.editor.cancel();
    expect(request.signal.aborted).toBe(false);
    request.result.resolve({ success: true });
    await applying;
    expect(context.notices).toEqual([]);
  });

  it('replaces the Asset revision it selected from, until a conflict refresh', async () => {
    const context = setup();
    const { decoded, applying, request } = await saving(context);
    const newer = { ...asset, sourceSetRevision: '4' };
    context.editor.receiveProfile({ ...profile, asset: newer });
    expect(request.command).toMatchObject({ asset });
    request.result.resolve({
      success: false,
      error: { message: 'Conflict', versionConflict: true },
    });
    await expect.poll(() => context.refreshes.length).toBe(1);
    context.refreshes[0].resolve({ version: 1, asset: newer });
    await applying;
    const retrying = context.editor.apply(policy);
    decoded.encodes[1].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(2);
    expect(context.requests[1].command).toMatchObject({ asset: newer });
    context.requests[1].result.resolve({ success: true });
    await retrying;
  });
});
