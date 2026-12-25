import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { PictureImportStore } from '../../src/capabilities/picture-imports/index.js';

export interface PictureImportStoreFixture {
  store: PictureImportStore;
  add(profileIds: readonly string[], at: Date): Promise<void>;
}

const now = new Date('2030-01-01T00:00:00Z');
const after = (ms: number) => new Date(now.getTime() + ms);
const run = Effect.runPromise;
const claim = async (store: PictureImportStore, at = now) => {
  const job = await run(store.claim('owner', at, 1000));
  if (!job) throw new Error('Expected an import claim');
  return job;
};

const cases: ReadonlyArray<{
  id: string;
  check(fixture: PictureImportStoreFixture): Promise<void>;
}> = [
  {
    id: 'pages due jobs by deadline and Profile, without jobs that are leased or not due yet',
    async check({ store, add }) {
      const ids = Array.from({ length: 103 }, (_, i) => `import_${String(i).padStart(3, '0')}`);
      await add(ids, now);
      await add(['a_later'], after(1));
      await run(store.claim('import_102', now, 1000));
      const first = await run(store.due(now));
      expect(first).toHaveLength(100);
      expect(first[0]).toEqual({ profileId: 'import_000', nextAttemptAt: now });
      const cursor = first.at(-1);
      expect(cursor?.profileId).toBe('import_099');
      const rest = [
        { profileId: 'import_100', nextAttemptAt: now },
        { profileId: 'import_101', nextAttemptAt: now },
      ];
      expect(await run(store.due(now, cursor))).toEqual(rest);
      expect(await run(store.due(now)), 'a scan claims nothing').toEqual(first);
      expect(await run(store.due(after(1), cursor)), 'a later deadline sorts last').toEqual([
        ...rest,
        { profileId: 'a_later', nextAttemptAt: after(1) },
      ]);
    },
  },
  {
    id: 'claims a due job once per lease and counts every claim',
    async check({ store, add }) {
      await add(['owner'], now);
      expect(await run(store.claim('stranger', now, 1000)), 'no job').toBeNull();
      expect(await run(store.claim('owner', after(-1), 1000)), 'not due').toBeNull();
      const first = await claim(store);
      expect(first).toMatchObject({ profileId: 'owner', attempts: 0 });
      expect(await run(store.claim('owner', after(999), 1000)), 'leased').toBeNull();
      const second = await claim(store, after(1000));
      expect(second).toMatchObject({ profileId: 'owner', attempts: 1 });
      expect(second.leaseToken).not.toBe(first.leaseToken);
    },
  },
  {
    id: 'ignores writes from a superseded lease',
    async check({ store, add }) {
      await add(['owner'], now);
      const first = await claim(store);
      const second = await claim(store, after(1000));
      await run(store.end(first));
      await run(store.reschedule(first, { at: now, attempts: 9, retrying: true }));
      expect(await run(store.due(after(1000))), 'still leased').toEqual([]);
      await run(store.reschedule(second, { at: now, attempts: 1, retrying: false }));
      expect(await claim(store)).toMatchObject({ attempts: 1 });
    },
  },
  {
    id: 'releases a rescheduled job until its next attempt',
    async check({ store, add }) {
      await add(['owner'], now);
      const job = await claim(store);
      await run(store.reschedule(job, { at: after(5000), attempts: 0, retrying: true }));
      expect(await run(store.due(after(4999)))).toEqual([]);
      expect(await run(store.due(after(5000)))).toEqual([
        { profileId: 'owner', nextAttemptAt: after(5000) },
      ]);
      expect(await claim(store, after(5000))).toMatchObject({ attempts: 0 });
    },
  },
  {
    id: 'never offers an ended job again',
    async check({ store, add }) {
      await add(['owner'], now);
      await run(store.end(await claim(store)));
      expect(await run(store.due(after(86_400_000)))).toEqual([]);
      expect(await run(store.claim('owner', after(86_400_000), 1000))).toBeNull();
    },
  },
];

/** Each participant supplies a fresh, empty store. */
export function pictureImportStoreContract(
  fixture: () => PictureImportStoreFixture | Promise<PictureImportStoreFixture>
) {
  for (const { id, check } of cases) {
    it(id, async () => {
      await check(await fixture());
    });
  }
}
