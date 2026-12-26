import { type Effect, Layer, ManagedRuntime } from 'effect';
import { expect, it } from 'vitest';
import {
  Creation,
  creationLayer,
  type WorkflowStore,
} from '../../src/capabilities/creation/index.js';
import {
  Deletion,
  deletionLayer,
  DeletionStore,
  type EraseContributor,
} from '../../src/capabilities/deletion/index.js';

const namespace = 'authors';
export const erasureTrace = {
  traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01',
  tracestate: 'v=1',
};
export const erase = (commandId: string, contributorId: string): EraseContributor => ({
  commandId,
  contributorId,
  occurrence: { id: `event-${commandId}`, source: 'https://wallpaperdb/user', ...erasureTrace },
});

export function deletionRuntime<E, Extra = never>(
  store: Layer.Layer<WorkflowStore | DeletionStore | Extra, E>
) {
  const runtime = ManagedRuntime.make(
    Layer.merge(creationLayer(namespace), deletionLayer(namespace)).pipe(Layer.provideMerge(store))
  );
  const begin = async (subject: string, key: string) => {
    const begun = await runtime.runPromise(
      Creation.use((c) => c.begin({ namespace, subject }, key))
    );
    if (begun.kind !== 'wallpaper') throw new Error(`Expected a Wallpaper, got ${begun.kind}`);
    return begun.wallpaper;
  };
  const attach = async (subject: string, key: string) => {
    const wallpaper = await begin(subject, key);
    const assetId = `asset-of-${wallpaper.id}`;
    const { id: wallpaperId, commandId, creationEventId } = wallpaper;
    const created = {
      wallpaperId,
      commandId,
      creationEventId,
      outcome: 'created' as const,
      assetId,
    };
    await runtime.runPromise(Creation.use((c) => c.assetResult(created)));
    return { ...wallpaper, assetId, created };
  };
  const publish = async (subject: string, key: string) => {
    const wallpaper = await attach(subject, key);
    const intent = { candidateId: `candidate-${key}`, intentId: `intent-${key}` };
    const confirmation = {
      ...intent,
      assetId: wallpaper.assetId,
      sourceId: 'source',
      defaultSourceId: 'source',
      initialAnalysisSourceId: 'source',
      occurrenceId: `accepted-${key}`,
    };
    await runtime.runPromise(
      Creation.use((c) => c.expectSource(wallpaper.owner, wallpaper.id, intent))
    );
    expect(await runtime.runPromise(Creation.use((c) => c.sourceAccepted(confirmation)))).toBe(
      'applied'
    );
    return { ...wallpaper, confirmation };
  };
  return {
    runtime,
    close: () => runtime.dispose(),
    begin,
    attach,
    publish,
    creation: <A, F>(run: (c: Creation['Service']) => Effect.Effect<A, F>) =>
      runtime.runPromise(Creation.use(run)),
    deletion: <A, F>(run: (d: Deletion['Service']) => Effect.Effect<A, F>) =>
      runtime.runPromise(Deletion.use(run)),
    store: <A, F>(run: (s: DeletionStore['Service']) => Effect.Effect<A, F>) =>
      runtime.runPromise(DeletionStore.use(run)),
  };
}
type Fixture = Omit<ReturnType<typeof deletionRuntime>, 'runtime'>;

/** Cases that every DeletionStore passes together with its WorkflowStore. */
export function deletionStoreContract(tags: { readonly tags: string[] }, setup: () => Fixture) {
  const using = async (run: (fixture: Fixture) => Promise<void>) => {
    const fixture = setup();
    try {
      await run(fixture);
    } finally {
      await fixture.close();
    }
  };
  it('hides a deleted Wallpaper and answers a repeated deletion', tags, () =>
    using(async ({ publish, creation, deletion }) => {
      const wallpaper = await publish('contract-hide', 'one');
      const kept = await publish('contract-hide', 'two');
      expect(await deletion((d) => d.deleteWallpaper(wallpaper.id))).toBe('deleted');
      expect(await deletion((d) => d.deleteWallpaper(wallpaper.id))).toBe('already-deleted');
      expect(await deletion((d) => d.deleteWallpaper('missing'))).toBe('unavailable');
      expect(await creation((c) => c.get(wallpaper.owner, wallpaper.id))).toEqual({
        kind: 'unavailable',
      });
      expect((await creation((c) => c.list(wallpaper.owner))).map(({ id }) => id)).toEqual([
        kept.id,
      ]);
    })
  );
  it(
    'lists every published Wallpaper once in a stable order, without unpublished and deleted ones',
    tags,
    () =>
      using(async ({ attach, publish, creation, deletion }) => {
        const subject = 'contract-listing';
        await attach(subject, 'unpublished');
        const ids: string[] = [];
        for (const key of ['a', 'b', 'c', 'd', 'e']) ids.push((await publish(subject, key)).id);
        const list = (after: string | undefined, limit: number) =>
          creation((c) => c.listPublished({ after, limit })).then((page) =>
            page.map(({ wallpaperId }) => wallpaperId)
          );
        const order = await list(undefined, 1000);
        expect(order, 'complete').toEqual(expect.arrayContaining(ids));
        expect(new Set(order).size, 'without duplicates').toBe(order.length);
        expect(await list(undefined, 2), 'first page').toEqual(order.slice(0, 2));
        expect(await list(order[1], 2), 'second page').toEqual(order.slice(2, 4));
        expect(await list(order.at(-1), 2), 'after the last Wallpaper').toEqual([]);
        const mine = (page: readonly string[]) => page.filter((id) => ids.includes(id));
        const [first, second, ...rest] = mine(order);
        if (!first || !second) throw new Error('Expected the published Wallpapers');
        expect(mine(order), 'without the unpublished one').toHaveLength(5);
        await deletion((d) => d.deleteWallpaper(second));
        expect(mine(await list(undefined, 1000)), 'without the deleted one').toEqual([
          first,
          ...rest,
        ]);
        expect(mine(await list(second, 1000)), 'continues after a deleted one').toEqual(rest);
      })
  );
  it('lists the facts and the time that the publication announced', tags, () =>
    using(async ({ publish, creation }) => {
      const before = new Date().toISOString();
      const { id, assetId } = await publish('contract-facts', 'key');
      const listed = (
        await creation((c) => c.listPublished({ after: undefined, limit: 1000 }))
      ).find(({ wallpaperId }) => wallpaperId === id);
      expect(listed, 'all public facts and no private ones').toEqual({
        wallpaperId: id,
        contributorId: 'contract-facts',
        assetId,
        firstSourceId: 'source',
        initialAnalysisSourceId: 'source',
        version: 1,
        publishedAt: expect.any(String),
      });
      expect((listed?.publishedAt ?? '') >= before).toBe(true);
    })
  );
  it('forgets the request key of a deleted Wallpaper', tags, () =>
    using(async ({ begin, deletion }) => {
      const wallpaper = await begin('contract-key', 'repeated');
      await deletion((d) => d.deleteWallpaper(wallpaper.id));
      expect((await begin('contract-key', 'repeated')).id).not.toBe(wallpaper.id);
    })
  );
  it('names the Assets of deleted Wallpapers, published or not', tags, () =>
    using(async ({ attach, begin, publish, deletion }) => {
      const published = await publish('contract-assets', 'published');
      const attached = await attach('contract-assets', 'attached');
      const without = await begin('contract-assets', 'without-asset');
      const kept = await publish('contract-assets', 'kept');
      const before = await deletion((d) => d.deletedAssets());
      for (const { id } of [published, attached, without])
        await deletion((d) => d.deleteWallpaper(id));
      const named = await deletion((d) => d.deletedAssets());
      expect(named.filter((id) => !before.includes(id)).sort()).toEqual(
        [published.assetId, attached.assetId].sort()
      );
      expect(named).not.toContain(kept.assetId);
    })
  );
  it('fences only the erased contributor until the fence expires', tags, () =>
    using(async ({ begin, creation, store }) => {
      const erased = { namespace, subject: 'contract-fence' };
      const existing = await begin(erased.subject, 'existing');
      const fence = () => store((s) => s.fence(erased, erase('fence', erased.subject)));
      expect(await fence()).toBe('fenced');
      expect(await fence()).toBe('fenced');
      expect(
        await store((s) =>
          s.fence({ namespace, subject: 'contract-other' }, erase('fence', 'contract-other'))
        )
      ).toBe('conflict');
      for (const key of ['existing', 'late'])
        expect(await creation((c) => c.begin(erased, key))).toEqual({
          kind: 'contributor-erased',
        });
      expect(await creation((c) => c.begin({ namespace, subject: 'contract-other' }, 'k'))).toEqual(
        expect.objectContaining({ kind: 'wallpaper' })
      );
      // An unfinished erasure has no expiry to pass.
      await store((s) => s.removeExpired(new Date('9999-01-01T00:00:00.000Z')));
      expect(await creation((c) => c.begin(erased, 'late'))).toEqual({
        kind: 'contributor-erased',
      });
      const past = new Date('2020-01-01T00:00:00.000Z');
      await store((s) => s.complete('fence', past, past));
      expect((await begin(erased.subject, 'existing')).id).toBe(existing.id);
      await store((s) => s.removeExpired(new Date('9999-01-01T00:00:00.000Z')));
      const queued = await store((s) => s.claimResult(past, new Date('9999-01-01T00:00:00.000Z')));
      expect(queued?.commandId).toBe('fence');
      if (queued) await store((s) => s.resultSent(queued));
      await store((s) => s.removeExpired(new Date('9999-01-01T00:00:00.000Z')));
      expect(await store((s) => s.claimResult(past, past))).toBeNull();
    })
  );
  it("removes the erased contributor's Wallpapers in bounded batches and counts them", tags, () =>
    using(async ({ begin, publish, creation, store }) => {
      const owner = { namespace, subject: 'contract-batches' };
      for (const key of ['a', 'b']) await begin(owner.subject, key);
      await publish(owner.subject, 'c');
      const other = await begin('contract-bystander', 'a');
      await store((s) => s.fence(owner, erase('batches', owner.subject)));
      const next = () =>
        store((s) =>
          s.removeNext(
            'batches',
            ({ id, commandId, creationEventId, assetId }) => ({
              wallpaper: {
                id,
                commandId,
                creationEventId,
                assetId,
                deletionCommandId: `delete:${id}`,
                deletedAt: '2026-12-24T00:00:00.000Z',
                state: 'deleted',
                version: 2,
              },
            }),
            2
          )
        );
      expect([await next(), await next(), await next()]).toEqual([2, 1, 0]);
      expect(await creation((c) => c.list(owner))).toEqual([]);
      expect(await creation((c) => c.get(other.owner, other.id))).toMatchObject({
        kind: 'wallpaper',
      });
      const completedAt = new Date('2026-12-24T00:00:00.000Z');
      const expiresAt = new Date('2027-01-07T00:00:00.000Z');
      await store((s) => s.complete('batches', completedAt, expiresAt));
      expect(await store((s) => s.claimResult(completedAt, expiresAt))).toMatchObject({
        commandId: 'batches',
        deletedWallpapers: 3,
      });
    })
  );
  it('leases a result until it is sent and sends it again for a repeated command', tags, () =>
    using(async ({ store }) => {
      const at = (seconds: number) => new Date(Date.UTC(2026, 11, 24, 0, 0, seconds));
      const owner = { namespace, subject: 'contract-results' };
      const claim = (now: number, until: number) => store((s) => s.claimResult(at(now), at(until)));
      const complete = (now: number) =>
        store((s) => s.complete('results', at(now), at(now + 100_000)));
      await store((s) => s.fence(owner, erase('results', owner.subject)));
      expect(await claim(0, 30)).toBeNull();
      await complete(0);
      const abandoned = await claim(0, 30);
      expect(abandoned).toMatchObject({
        commandId: 'results',
        completedAt: at(0),
        occurrence: erase('results', owner.subject).occurrence,
      });
      expect(await claim(29, 60)).toBeNull();
      const retried = await claim(30, 60);
      if (!abandoned || !retried) throw new Error('Expected both claims');
      await store((s) => s.resultSent(abandoned));
      expect(await claim(60, 90)).not.toBeNull();
      await complete(61);
      await store((s) => s.resultSent(retried));
      const repeated = await claim(61, 120);
      expect(repeated).toMatchObject({ completedAt: at(0) });
      if (!repeated) throw new Error('Expected the repeated result');
      await store((s) => s.resultSent(repeated));
      expect(await claim(1000, 1030)).toBeNull();
    })
  );
}
