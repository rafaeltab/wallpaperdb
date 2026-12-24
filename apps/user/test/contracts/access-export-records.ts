import { Effect } from 'effect';
import { expect, it } from 'vitest';
import type { ProfileRecordStore } from '../../src/capabilities/access-export/index.js';

export interface ProfileRecordStoreFixture {
  store: ProfileRecordStore;
  // Adapter-specific setup. These are not operations on ProfileRecordStore.
  create(profileId: string, handle: string, now: Date): Promise<void>;
  rename(profileId: string, displayName: string, now: Date): Promise<void>;
  erase(profileId: string): Promise<void>;
  own(profileId: string, wallpaperId: string): Promise<void>;
}

const beforeEverything = new Date('2000-01-01T00:00:00.000Z');
// Later than the wall clock, so an adapter records exactly this acceptance time.
const at = (minute: number) => new Date(Date.UTC(2040, 0, 1, 0, minute));
const read = (f: ProfileRecordStoreFixture, profileId: string, eventsAfter = beforeEverything) =>
  Effect.runPromise(f.store.read(profileId, eventsAfter)).then((records) => {
    if (!records) throw new Error('Expected a User who is not erased');
    return records;
  });

const cases: ReadonlyArray<{
  id: string;
  check(fixture: ProfileRecordStoreFixture): Promise<void>;
}> = [
  {
    id: 'returns the current Profile and its events in occurrence order',
    async check(f) {
      await f.create('contract-owner', 'ada', at(0));
      await f.rename('contract-owner', 'Grace', at(1));
      await f.rename('contract-owner', 'Edsger', at(2));
      const records = await read(f, 'contract-owner');
      expect(records.profile).toMatchObject({
        id: 'contract-owner',
        handle: 'ada',
        displayName: 'Edsger',
        version: 3,
      });
      expect(records.events.map(({ type, occurredAt }) => [type, occurredAt])).toEqual([
        ['profile.created', at(0).toISOString()],
        ['profile.updated', at(1).toISOString()],
        ['profile.updated', at(2).toISOString()],
      ]);
    },
  },
  {
    id: 'returns only events strictly newer than the cutoff',
    async check(f) {
      await f.create('contract-owner', 'ada', at(0));
      await f.rename('contract-owner', 'Grace', at(1));
      const newer = await read(f, 'contract-owner', at(0));
      expect(newer.events.map((event) => event.occurredAt)).toEqual([at(1).toISOString()]);
      const none = await read(f, 'contract-owner', at(1));
      expect(none.events).toEqual([]);
      expect(none.profile, 'the cutoff limits events only').toMatchObject({ version: 2 });
    },
  },
  {
    id: 'never returns the records of another Profile',
    async check(f) {
      await f.create('contract-owner', 'ada', at(0));
      await f.create('contract-other', 'eve', at(1));
      const records = await read(f, 'contract-owner');
      expect(records.profile?.id).toBe('contract-owner');
      expect(records.events.map((event) => event.occurredAt)).toEqual([at(0).toISOString()]);
    },
  },
  {
    id: 'returns empty records for a User without a Profile',
    async check(f) {
      await f.create('contract-other', 'eve', at(0));
      expect(await read(f, 'contract-owner')).toEqual({
        profile: null,
        aliases: [],
        pictureAssetId: null,
        events: [],
        ownedWallpaperIds: [],
      });
    },
  },
  {
    id: 'returns the owned Wallpaper IDs in order, even without a Profile',
    async check(f) {
      await f.own('contract-owner', 'wlp_b');
      await f.own('contract-other', 'wlp_c');
      await f.own('contract-owner', 'wlp_a');
      const records = await read(f, 'contract-owner');
      expect(records.profile).toBeNull();
      expect(records.ownedWallpaperIds).toEqual(['wlp_a', 'wlp_b']);
    },
  },
  {
    id: 'reports an erased User instead of returning empty records',
    async check(f) {
      await f.create('contract-owner', 'ada', at(0));
      await f.create('contract-other', 'eve', at(0));
      const isErased = (profileId: string) => Effect.runPromise(f.store.isErased(profileId));
      expect(await isErased('contract-owner')).toBe(false);
      await f.erase('contract-owner');
      await f.erase('contract-newcomer');
      for (const profileId of ['contract-owner', 'contract-newcomer']) {
        expect(await Effect.runPromise(f.store.read(profileId, beforeEverything))).toBeNull();
        expect(await isErased(profileId)).toBe(true);
      }
      expect(await isErased('contract-other')).toBe(false);
      expect((await read(f, 'contract-other')).profile).toMatchObject({ id: 'contract-other' });
    },
  },
];

/** Each participant supplies fresh state. */
export function profileRecordStoreContract(
  fixture: () => ProfileRecordStoreFixture | Promise<ProfileRecordStoreFixture>
) {
  for (const { id, check } of cases) {
    it(id, async () => {
      await check(await fixture());
    });
  }
}
