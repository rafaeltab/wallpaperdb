import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deletionRuntime, deletionStoreContract, erase } from './contracts/deletion-store.js';
import { controlledStore } from './helpers/controlled-store.js';
import { capabilityTests, drivenAdapterUnitTests } from './helpers/tags.js';

describe('controlled deletion store', () => {
  deletionStoreContract(drivenAdapterUnitTests, () => deletionRuntime(controlledStore().layer));
});

describe('Wallpaper deletion', capabilityTests, () => {
  const deletedAt = '2026-12-24T12:00:00.000Z';
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(deletedAt);
  });
  afterEach(() => vi.useRealTimers());
  function setup() {
    const store = controlledStore();
    const fixture = deletionRuntime(store.layer);
    return { ...store, ...fixture, [Symbol.asyncDispose]: fixture.close };
  }

  it('announces a published Wallpaper and deletes its Asset', async () => {
    await using s = setup();
    const { id, assetId } = await s.publish('creator', 'key');
    await s.deletion((d) => d.deleteWallpaper(id));
    expect(s.messages()).toEqual([
      { kind: 'asset-deletion', commandId: `delete:${id}`, wallpaperId: id, assetId },
      { kind: 'deletion', wallpaperId: id, assetId, version: 2 },
    ]);
  });

  it('keeps nothing about the contributor or their request', async () => {
    await using s = setup();
    const { id, assetId, commandId, creationEventId } = await s.publish('creator', 'request-key');
    await s.deletion((d) => d.deleteWallpaper(id));
    expect(s.record(id)).toEqual({
      id,
      assetId,
      commandId,
      creationEventId,
      deletionCommandId: `delete:${id}`,
      deletedAt,
      state: 'deleted',
      version: 2,
    });
  });

  it('deletes the Asset of an unpublished Wallpaper without an announcement', async () => {
    await using s = setup();
    const { id, assetId, owner } = await s.attach('creator', 'key');
    await s.creation((c) => c.expectSource(owner, id, { candidateId: 'c', intentId: 'i' }));
    await s.deletion((d) => d.deleteWallpaper(id));
    expect(s.messages()).toEqual([
      { kind: 'asset-deletion', commandId: `delete:${id}`, wallpaperId: id, assetId },
    ]);
    const late = {
      assetId,
      candidateId: 'c',
      intentId: 'i',
      sourceId: 'source',
      defaultSourceId: 'source',
      initialAnalysisSourceId: 'source',
      occurrenceId: 'late',
    };
    expect(await s.creation((c) => c.sourceAccepted(late))).toBe('ignored');
  });

  it('deletes an Asset that is confirmed only after the deletion, once', async () => {
    await using s = setup();
    const { id, commandId, creationEventId } = await s.begin('creator', 'key');
    await s.deletion((d) => d.deleteWallpaper(id));
    expect(s.messages()).toEqual([]);
    const created = {
      wallpaperId: id,
      commandId,
      creationEventId,
      outcome: 'created' as const,
      assetId: 'late-asset',
    };
    const confirm = (result: typeof created) => s.creation((c) => c.assetResult(result));
    expect(await confirm({ ...created, commandId: 'unrelated' })).toBe('ignored');
    expect(await confirm({ ...created, creationEventId: 'unrelated' })).toBe('ignored');
    expect(await confirm(created)).toBe('applied');
    expect(await confirm(created)).toBe('ignored');
    expect(s.messages()).toEqual([
      {
        kind: 'asset-deletion',
        commandId: `delete:${id}`,
        wallpaperId: id,
        assetId: 'late-asset',
      },
    ]);
  });

  it('raises a refused Asset deletion and accepts a confirmed one', async () => {
    await using s = setup();
    const { id, assetId } = await s.publish('creator', 'key');
    await s.deletion((d) => d.deleteWallpaper(id));
    const answer = (outcome: 'deleted' | 'already-deleted' | 'rejected') =>
      s.creation((c) =>
        c.assetResult({
          wallpaperId: id,
          commandId: `delete:${id}`,
          creationEventId: `asset-delete:${id}`,
          outcome,
          assetId: outcome === 'rejected' ? null : assetId,
        })
      );
    expect(await answer('deleted')).toBe('applied');
    expect(await answer('already-deleted')).toBe('applied');
    expect(await answer('rejected')).toBe('requires-attention');
  });

  it('erases every Wallpaper of one contributor, across batches', async () => {
    await using s = setup();
    for (let index = 0; index < 101; index++) await s.begin('erased', `key-${index}`);
    const published = await s.publish('erased', 'published');
    const other = await s.publish('other', 'published');
    expect(await s.deletion((d) => d.eraseContributor(erase('erasure', 'erased')))).toBe('erased');
    expect(await s.creation((c) => c.list(published.owner))).toEqual([]);
    expect(await s.creation((c) => c.get(other.owner, other.id))).toMatchObject({
      kind: 'wallpaper',
    });
    expect(s.messages().filter(({ kind }) => kind === 'deletion')).toEqual([
      expect.objectContaining({ wallpaperId: published.id, version: 2 }),
    ]);
    expect(await s.store((d) => d.claimResult(new Date(), new Date()))).toMatchObject({
      commandId: 'erasure',
      deletedWallpapers: 102,
    });
  });

  it('fences the contributor for 14 days and repeats the first result', async () => {
    await using s = setup();
    const owner = { namespace: 'authors', subject: 'erased' };
    await s.begin('erased', 'key');
    const command = erase('erasure', 'erased');
    await s.deletion((d) => d.eraseContributor(command));
    vi.setSystemTime('2027-01-07T11:59:59.999Z');
    await s.deletion((d) => d.removeExpiredErasures());
    expect(await s.creation((c) => c.begin(owner, 'key'))).toEqual({ kind: 'contributor-erased' });
    expect(await s.deletion((d) => d.eraseContributor(command))).toBe('erased');
    const claimed = await s.store((d) => d.claimResult(new Date(), new Date()));
    expect(claimed).toMatchObject({
      deletedWallpapers: 1,
      completedAt: new Date(deletedAt),
    });
    vi.setSystemTime('2027-01-07T12:00:00.000Z');
    await s.deletion((d) => d.removeExpiredErasures());
    expect(await s.creation((c) => c.begin(owner, 'key'))).toMatchObject({ kind: 'wallpaper' });
    // Queued result survives expiry until delivered.
    const redelivered = await s.store((d) => d.claimResult(new Date(), new Date()));
    expect(redelivered).toMatchObject({ deletedWallpapers: 1 });
    if (!redelivered) throw new Error('Expected queued result');
    await s.store((d) => d.resultSent(redelivered));
    await s.deletion((d) => d.removeExpiredErasures());
    expect(await s.store((d) => d.claimResult(new Date(), new Date()))).toBeNull();
  });

  it('refuses a command ID that already names another contributor', async () => {
    await using s = setup();
    const { id, owner } = await s.publish('other', 'key');
    await s.deletion((d) => d.eraseContributor(erase('erasure', 'erased')));
    expect(await s.deletion((d) => d.eraseContributor(erase('erasure', 'other')))).toBe('conflict');
    expect(await s.creation((c) => c.get(owner, id))).toMatchObject({ kind: 'wallpaper' });
  });
});
