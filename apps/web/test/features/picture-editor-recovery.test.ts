import { describe, expect, it } from 'vitest';
import { capabilityTests } from '../helpers/tags';
import {
  asset,
  canonical,
  deferred,
  policy,
  profile,
  selectReady,
  setup,
} from './controlled-picture-editor';

describe('picture conflict recovery while Asset is slow or down', capabilityTests, () => {
  it('ignores an obsolete Asset read after replacing the session', async () => {
    const context = setup();
    const decoded = await selectReady(context);
    const applying = context.editor.apply(policy);
    decoded.encodes[0].result.resolve(canonical);
    await expect.poll(() => context.requests.length).toBe(1);
    context.requests[0].result.resolve({
      success: false,
      error: { message: 'Conflict', versionConflict: true },
    });
    await expect.poll(() => context.refreshes.length).toBe(1);
    const read = deferred<typeof asset>();
    context.refreshes[0].resolve({ version: 7, asset: read.promise });
    await expect.poll(() => context.isBusy()).toBe(false);
    context.editor.close();
    context.editor.open();
    const current = context.editor.getSnapshot();
    read.resolve({ ...asset, sourceSetRevision: '7' });
    await applying;
    expect(context.editor.getSnapshot()).toBe(current);
  });

  it('retries a conflicting removal at the refreshed version without waiting for Asset', async () => {
    const context = setup();
    context.editor.requestRemoval();
    const removing = context.editor.confirmRemoval();
    context.requests[0].result.resolve({
      success: false,
      error: { message: 'Conflict', versionConflict: true },
    });
    await expect.poll(() => context.refreshes.length).toBe(1);
    context.refreshes[0].resolve({ version: 7, asset: deferred<typeof asset>().promise });
    await removing;
    expect(context.editor.getSnapshot().recovery).toBe('review');
    context.editor.receiveProfile({ ...profile, version: 7 });
    context.editor.requestRemoval();
    const retrying = context.editor.confirmRemoval();
    expect(context.requests[1].command).toEqual({ action: 'remove', expectedVersion: 7 });
    context.requests[1].result.resolve({ success: true });
    await retrying;
    expect(context.notices).toEqual(['Generated avatar selected']);
  });
});
