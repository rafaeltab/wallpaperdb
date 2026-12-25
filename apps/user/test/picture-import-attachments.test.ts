import { describe, expect, it } from 'vitest';
import { controlledAttachments as controlled } from './helpers/picture-attachments.js';
import { capabilityTests } from './helpers/tags.js';

describe('Picture import attachment', capabilityTests, () => {
  it('reserves an import attachment and continues it until it is attached', async () => {
    const c = controlled();
    c.startImport();
    const first = await c.importing();
    if (first.kind !== 'attachment') throw new Error(first.kind);
    expect(first).toMatchObject({
      reserved: true,
      attachment: { origin: 'clerk-import', expectedVersion: 4, state: 'creating-asset' },
    });
    await c.created(first.attachment);
    expect(await c.importing()).toMatchObject({
      kind: 'attachment',
      reserved: false,
      attachment: { id: first.attachment.id, state: 'awaiting-source', assetId: 'asset-A' },
    });
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, first.attachment.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    expect(await c.source()).toBe('applied');
    expect(c.profile()).toMatchObject({ version: 5, pictureAssetId: 'asset-A' });
    expect(await c.importing()).toEqual({ kind: 'conflict' });
    expect(c.intents.size).toBe(1);
  });

  it('replaces an import attachment that another Profile edit outdated', async () => {
    const c = controlled();
    c.startImport();
    const first = await c.importing();
    if (first.kind !== 'attachment') throw new Error(first.kind);
    await c.created(first.attachment);
    c.editProfile();
    const next = await c.importing();
    expect(next).toMatchObject({
      kind: 'attachment',
      reserved: true,
      attachment: { expectedVersion: 5, state: 'creating-asset' },
    });
    expect(await c.importing()).toEqual({ ...next, reserved: false });
    expect(c.intents.get(first.attachment.id)).toMatchObject({
      state: 'abandoned',
      deletion: 'pending',
    });
  });

  it('starts a fresh import attachment after Asset refused to create one', async () => {
    const c = controlled();
    c.startImport();
    const first = await c.importing();
    if (first.kind !== 'attachment') throw new Error(first.kind);
    await c.run((s) =>
      s.assetResult({
        attachmentId: first.attachment.id,
        commandId: first.attachment.commandId,
        causationId: first.attachment.creationEventId,
        outcome: 'rejected',
        assetId: null,
      })
    );
    const next = await c.importing();
    expect(next).toMatchObject({ kind: 'attachment', reserved: true });
    expect(c.intents.size).toBe(2);
  });

  it('never starts an import attachment while the owner has an unfinished one', async () => {
    const c = controlled();
    const own = await c.begin();
    // An owner's attachment that predates this import job did not end it.
    c.startImport();
    expect(await c.importing()).toEqual({ kind: 'conflict' });
    expect(c.profile().pictureIntentId).toBe(own.id);
    expect(c.intents.get(own.id)?.state).toBe('creating-asset');
    expect(c.intents.size).toBe(1);
  });

  it('refuses a superseded import lease', async () => {
    const c = controlled();
    c.startImport();
    expect(await c.importing('superseded')).toEqual({ kind: 'conflict' });
    expect(c.intents.size).toBe(0);
  });

  it('ends the import for good when the owner starts an attachment', async () => {
    const c = controlled();
    c.startImport();
    const imported = await c.importing();
    if (imported.kind !== 'attachment') throw new Error(imported.kind);
    await c.created(imported.attachment);
    const own = await c.begin();
    expect(c.importActive()).toBe(false);
    expect(c.intents.get(imported.attachment.id)).toMatchObject({
      state: 'abandoned',
      deletion: 'pending',
    });
    await c.run((s) => s.cancel({ profileId: 'owner' }, own.id));
    expect(await c.importing()).toEqual({ kind: 'conflict' });
  });
});
