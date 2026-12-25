import { describe, expect, it } from 'vitest';
import { controlledAttachments as controlled } from './helpers/picture-attachments.js';
import { capabilityTests } from './helpers/tags.js';

describe('Initial picture attachment', capabilityTests, () => {
  it.each(['creation', 'source', 'deletion'])(
    'does not dismiss independently recorded attention when applying a %s result',
    async (transition) => {
      const c = controlled();
      const i = await c.begin();
      if (transition !== 'creation') await c.created(i);
      if (transition === 'source')
        await c.run((s) =>
          s.expectSource({ profileId: 'owner' }, i.id, {
            candidateId: 'candidate-A',
            intentId: 'edit-A',
          })
        );
      if (transition === 'deletion') await c.run((s) => s.cancel({ profileId: 'owner' }, i.id));
      const retained = c.intents.get(i.id);
      if (!retained) throw new Error('Missing controlled attachment');
      // The Store supplies attention from another retained delivery responsibility.
      retained.attentionRequired = true;
      expect(
        transition === 'creation'
          ? await c.created(i)
          : transition === 'source'
            ? await c.source()
            : await c.run((s) =>
                s.assetResult({
                  attachmentId: i.id,
                  commandId: i.deleteCommandId,
                  causationId: i.deletionEventId,
                  outcome: 'deleted',
                  assetId: 'asset-A',
                })
              )
      ).toBe('applied');
      expect(c.intents.get(i.id)?.attentionRequired).toBe(true);
      expect(c.profile().pictureAssetId).toBe(transition === 'source' ? 'asset-A' : null);
    }
  );
  it('requires the registered Source confirmation and commits User attachment separately from Asset acceptance', async () => {
    const c = controlled();
    const i = await c.begin();
    expect(c.obligations.size).toBe(1);
    await c.created(i);
    expect(c.profile().pictureAssetId).toBeNull();
    expect(c.attachments).toEqual([]);
    expect(await c.source()).toBe('ignored');
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    expect(await c.source()).toBe('applied');
    expect(c.profile()).toMatchObject({ version: 5, pictureAssetId: 'asset-A' });
    expect(await c.source()).toBe('ignored');
    expect(c.attachments).toHaveLength(1);
  });
  it('attaches the first Source after the confirmation of a later one arrives first', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    const later = await c.run((s) =>
      s.sourceAccepted({
        assetId: 'asset-A',
        candidateId: 'candidate-B',
        intentId: 'edit-B',
        sourceId: 'source-B',
        defaultSourceId: 'source-B',
        initialAnalysisSourceId: 'source-A',
        occurrenceId: 'acceptance-B',
      })
    );
    expect(later).toBe('ignored');
    expect(c.profile().pictureAssetId).toBeNull();
    expect(await c.source()).toBe('applied');
    expect(c.attachments).toMatchObject([{ sourceId: 'source-A', causationId: 'acceptance-A' }]);
  });
  it('allows another candidate for the same attachment after a rejected edit while retaining registered confirmations', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'rejected-candidate',
        intentId: 'rejected-edit',
      })
    );
    const retry = await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    expect(retry.kind).toBe('attachment');
    expect(await c.source()).toBe('applied');
  });
  it('fences a late accepted candidate after a different edit becomes current', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-B',
        intentId: 'edit-B',
      })
    );
    expect(await c.source()).toBe('ignored');
    expect(c.profile().pictureAssetId).toBeNull();
    expect(c.intents.get(i.id)?.state).toBe('conflicted');
    expect(c.obligations.get(i.deletionEventId)).toEqual({
      operation: 'delete',
      assetId: 'asset-A',
    });
  });
  it('fences cancellation before a late create and durably deletes precisely that orphan', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.run((s) => s.cancel({ profileId: 'owner' }, i.id));
    expect(await c.created(i)).toBe('applied');
    expect(c.obligations.get(i.deletionEventId)).toEqual({
      operation: 'delete',
      assetId: 'asset-A',
    });
    expect(await c.created(i)).toBe('ignored');
    expect(c.obligations.size).toBe(2);
    expect(await c.source()).toBe('ignored');
    expect(c.profile().pictureAssetId).toBeNull();
    expect(
      await c.run((s) =>
        s.assetResult({
          attachmentId: i.id,
          commandId: i.deleteCommandId,
          causationId: i.deletionEventId,
          outcome: 'deleted',
          assetId: 'another-asset',
        })
      )
    ).toBe('ignored');
    expect(
      await c.run((s) =>
        s.assetResult({
          attachmentId: i.id,
          commandId: i.deleteCommandId,
          causationId: i.deletionEventId,
          outcome: 'deleted',
          assetId: 'asset-A',
        })
      )
    ).toBe('applied');
    expect(c.intents.get(i.id)?.deletion).toBe('complete');
  });
  it('retains a rejected orphan deletion for operator attention rather than silently completing it', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) => s.cancel({ profileId: 'owner' }, i.id));
    expect(
      await c.run((s) =>
        s.assetResult({
          attachmentId: i.id,
          commandId: i.deleteCommandId,
          causationId: i.deletionEventId,
          outcome: 'rejected',
          assetId: 'asset-A',
        })
      )
    ).toBe('requires-attention');
    expect(c.intents.get(i.id)).toMatchObject({
      state: 'cancelled',
      deletion: 'pending',
      attentionRequired: true,
    });
    expect(c.profile().pictureAssetId).toBeNull();
  });
  it('abandons a superseded intent without letting its late result attach or delete the next picture', async () => {
    const c = controlled();
    const old = await c.begin('old');
    const current = await c.begin('new');
    await c.created(old, 'orphan');
    await c.created(current, 'asset-A');
    expect(c.intents.get(old.id)?.state).toBe('abandoned');
    expect(c.obligations.get(old.deletionEventId)).toEqual({
      operation: 'delete',
      assetId: 'orphan',
    });
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, current.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    await c.source();
    await c.created(old, 'orphan');
    expect(c.profile().pictureAssetId).toBe('asset-A');
    expect(c.obligations.get(current.deletionEventId)).toBeUndefined();
  });
  it('detects Profile conflicts at confirmation without replacing the newer Profile', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    c.editProfile();
    expect(await c.source()).toBe('ignored');
    expect(c.profile()).toMatchObject({ version: 5, pictureAssetId: null });
    expect(c.intents.get(i.id)?.state).toBe('conflicted');
    expect(c.obligations.get(i.deletionEventId)).toEqual({
      operation: 'delete',
      assetId: 'asset-A',
    });
  });
  it('replays the same intent and rejects different expected-version reuse or foreign access', async () => {
    const c = controlled();
    const i = await c.begin();
    expect(await c.begin()).toEqual(i);
    expect(c.obligations.size).toBe(1);
    expect(await c.run((s) => s.begin({ profileId: 'owner' }, 'first', 5))).toEqual({
      kind: 'conflict',
    });
    expect(await c.run((s) => s.begin({ profileId: 'owner' }, 'new', 3))).toEqual({
      kind: 'conflict',
    });
    expect(await c.run((s) => s.get({ profileId: 'stranger' }, i.id))).toEqual({
      kind: 'unavailable',
    });
    expect(await c.run((s) => s.cancel({ profileId: 'stranger' }, i.id))).toEqual({
      kind: 'unavailable',
    });
  });
  it('does not attach forged, mismatched or noninitial Source confirmations', async () => {
    const c = controlled();
    const i = await c.begin();
    expect(
      await c.run((s) =>
        s.assetResult({
          attachmentId: i.id,
          commandId: i.commandId,
          causationId: 'wrong-occurrence',
          outcome: 'created',
          assetId: 'asset-A',
        })
      )
    ).toBe('ignored');
    await c.created(i);
    await c.run((s) =>
      s.expectSource({ profileId: 'owner' }, i.id, {
        candidateId: 'candidate-A',
        intentId: 'edit-A',
      })
    );
    expect(await c.source('asset-A', 'wrong-candidate')).toBe('ignored');
    expect(await c.source('asset-A', 'candidate-A', 'wrong-edit')).toBe('ignored');
    expect(
      await c.run((s) =>
        s.sourceAccepted({
          assetId: 'asset-A',
          candidateId: 'candidate-A',
          intentId: 'edit-A',
          sourceId: 'source-A',
          defaultSourceId: 'source-A',
          initialAnalysisSourceId: 'another-source',
          occurrenceId: 'event',
        })
      )
    ).toBe('ignored');
    expect(c.profile().pictureAssetId).toBeNull();
  });
});
describe('Source expectation', capabilityTests, () => {
  const expectSource = (
    c: ReturnType<typeof controlled>,
    id: string,
    { candidateId = 'candidate-A', intentId = 'edit-A', profileId = 'owner' } = {}
  ) => c.run((s) => s.expectSource({ profileId }, id, { candidateId, intentId }));

  it('hides the attachment from another User', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    expect(await expectSource(c, i.id, { profileId: 'stranger' })).toEqual({
      kind: 'unavailable',
    });
    expect(c.intents.get(i.id)?.state).toBe('awaiting-source');
    expect(c.obligations.get(i.deletionEventId)).toBeUndefined();
    expect(await c.source()).toBe('ignored');
  });
  it('accepts a Source identity at the 256-byte limit', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    const candidateId = 'é'.repeat(128);
    expect(await expectSource(c, i.id, { candidateId })).toMatchObject({ kind: 'attachment' });
    expect(await c.source('asset-A', candidateId)).toBe('applied');
  });
  it.each([
    { candidateId: '' },
    { intentId: '' },
    // 129 two-byte characters exceed the 256-byte identity limit.
    { candidateId: 'é'.repeat(129) },
    { intentId: 'x'.repeat(257) },
  ])('rejects a malformed Source identity %j without registering it', async (identity) => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    expect(await expectSource(c, i.id, identity)).toEqual({ kind: 'conflict' });
    expect(c.intents.get(i.id)?.state).toBe('awaiting-source');
    expect(c.intents.get(i.id)?.sourceIntent).toBeNull();
  });
  it('rejects a Source before the Asset exists', async () => {
    const c = controlled();
    const i = await c.begin();
    expect(await expectSource(c, i.id)).toEqual({ kind: 'conflict' });
    expect(c.intents.get(i.id)?.state).toBe('creating-asset');
  });
  it('rejects a Source after cancellation', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    await c.run((s) => s.cancel({ profileId: 'owner' }, i.id));
    expect(await expectSource(c, i.id)).toEqual({ kind: 'conflict' });
    expect(c.intents.get(i.id)?.state).toBe('cancelled');
    expect(await c.source()).toBe('ignored');
  });
  it('orphans the Asset when the Profile changed before the Source is expected', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    c.editProfile();
    expect(await expectSource(c, i.id)).toEqual({ kind: 'conflict' });
    expect(c.intents.get(i.id)?.state).toBe('conflicted');
    expect(c.intents.get(i.id)?.sourceIntent).toBeNull();
    expect(c.obligations.get(i.deletionEventId)).toEqual({
      operation: 'delete',
      assetId: 'asset-A',
    });
    expect(await c.source()).toBe('ignored');
    expect(c.profile().pictureAssetId).toBeNull();
  });
  it('rejects a malformed Source identity before checking the Profile', async () => {
    const c = controlled();
    const i = await c.begin();
    await c.created(i);
    c.editProfile();
    expect(await expectSource(c, i.id, { candidateId: '' })).toEqual({ kind: 'conflict' });
    expect(c.intents.get(i.id)?.state).toBe('awaiting-source');
    expect(c.obligations.get(i.deletionEventId)).toBeUndefined();
  });
});
