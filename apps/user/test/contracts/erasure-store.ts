import { Effect } from 'effect';
import { expect, it } from 'vitest';
import {
  type DueLedgerEntry,
  type ErasureCommand,
  type ErasureStore,
  receiptTokenLimit,
} from '../../src/capabilities/erasure/index.js';

export interface ErasureStoreFixture {
  store: ErasureStore;
  /** Observes the fence through the adapter's public interface. */
  isErased(profileId: string): Promise<boolean>;
}
const run = Effect.runPromise;
const at = (minutes: number) => new Date(Date.UTC(2040, 0, 1, 0, minutes));

const later = (now: Date) => new Date(now.getTime() + 1);
const forever = new Date(Date.UTC(2050, 0, 1));
/** Stores every ledger entry that is due at now. Open erasures get no other one before nextAt. */
async function record(store: ErasureStore, now: Date, nextAt = forever) {
  const entries: DueLedgerEntry[] = [];
  for (;;) {
    const entry = await run(store.claimLedgerEntry(now, later(now)));
    if (!entry) return entries;
    await run(store.ledgerEntryStored(entry, now, nextAt));
    entries.push(entry);
  }
}
async function begin(store: ErasureStore, profileId: string, now: Date, tokenHash?: string) {
  await run(store.begin(profileId, now, tokenHash));
  await record(store, now);
}
/** Claims every command that is due at now. */
async function claimAll(store: ErasureStore, now: Date) {
  const claimed: ErasureCommand[] = [];
  for (;;) {
    const command = await run(store.claimCommand(now, later(now)));
    if (!command) return claimed.sort((a, b) => a.target.localeCompare(b.target));
    claimed.push(command);
  }
}
const confirm = (
  store: ErasureStore,
  { id: commandId, target }: Pick<ErasureCommand, 'id' | 'target'>,
  now: Date,
  deletedWallpapers = 0
) =>
  run(
    store.confirmCommand(
      target === 'wallpapers' ? { commandId, target, deletedWallpapers } : { commandId, target },
      now
    )
  );
async function confirmAll(store: ErasureStore, now: Date) {
  const commands = await claimAll(store, now);
  for (const command of commands) await confirm(store, command, now);
  return commands;
}

const cases: ReadonlyArray<{ id: string; check(f: ErasureStoreFixture): Promise<void> }> = [
  {
    id: 'hands out a begun erasure once until its lease lapses',
    async check({ store }) {
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toBeNull();
      await begin(store, 'erased', at(0));
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toEqual({
        profileId: 'erased',
        attempts: 0,
      });
      expect(await run(store.claimIdentityDeletion(at(0), at(1)))).toBeNull();
      expect(await run(store.claimIdentityDeletion(at(1), at(2)))).toEqual({
        profileId: 'erased',
        attempts: 1,
      });
    },
  },
  {
    id: 'postpones a failed identity deletion until its retry time',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      await run(store.claimIdentityDeletion(at(0), at(1)));
      await run(store.retryIdentityDeletion('erased', at(5)));
      expect(await run(store.claimIdentityDeletion(at(4), at(6)))).toBeNull();
      expect(await run(store.claimIdentityDeletion(at(5), at(6)))).toMatchObject({ attempts: 1 });
    },
  },
  {
    id: 'never restarts a confirmed deletion while the fence holds',
    async check({ store, isErased }) {
      await begin(store, 'erased', at(0));
      await run(store.confirmIdentityDeletion('erased', at(1), at(10)));
      await begin(store, 'erased', at(1));
      await run(store.retryIdentityDeletion('erased', at(1)));
      expect(await run(store.claimIdentityDeletion(at(9), at(10)))).toBeNull();
      expect(await isErased('erased')).toBe(true);
    },
  },
  {
    id: 'removes only fences that expired after confirmation',
    async check({ store, isErased }) {
      await begin(store, 'unconfirmed', at(0));
      await begin(store, 'confirmed', at(0));
      await run(store.confirmIdentityDeletion('confirmed', at(1), at(10)));
      await confirmAll(store, at(2));
      await record(store, at(2));
      await run(store.removeExpired(at(9), at(0)));
      expect(await isErased('confirmed')).toBe(true);
      await run(store.removeExpired(at(10), at(0)));
      expect(await isErased('confirmed')).toBe(false);
      expect(await isErased('unconfirmed')).toBe(true);
    },
  },
  {
    id: 'makes one command for each target due, however often the erasure begins',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      await begin(store, 'erased', at(0));
      const commands = await claimAll(store, at(0));
      expect(commands).toMatchObject([
        { profileId: 'erased', target: 'assets', attempts: 0 },
        { profileId: 'erased', target: 'wallpapers', attempts: 0 },
      ]);
      expect(new Set(commands.map(({ id }) => id)).size).toBe(2);
    },
  },
  {
    id: 'hands an unconfirmed command out again after its lease or delay, with the same identity',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      const [first] = await claimAll(store, at(0));
      if (!first) throw new Error('fixture command missing');
      const [again] = await claimAll(store, at(1));
      expect(again).toEqual({ ...first, attempts: 1 });
      await run(store.postponeCommand(first.id, at(5)));
      expect((await claimAll(store, at(4))).map(({ id }) => id)).not.toContain(first.id);
      expect(await claimAll(store, at(5))).toContainEqual({ ...first, attempts: 2 });
    },
  },
  {
    id: 'counts a confirmation once and only for the target of its command',
    async check({ store }) {
      await begin(store, 'erased', at(0), 'hash');
      const [assets, wallpapers] = await claimAll(store, at(0));
      if (!assets || !wallpapers) throw new Error('fixture commands missing');
      expect(await confirm(store, { ...assets, target: 'wallpapers' }, at(1), 9)).toBe(false);
      expect(await confirm(store, wallpapers, at(1), 3)).toBe(true);
      expect(await confirm(store, wallpapers, at(1), 3)).toBe(false);
      expect(await run(store.receipt('hash'))).toEqual({
        deletedWallpapers: 3,
        assetsWithdrawn: false,
        identityDeleted: false,
        completedAt: null,
      });
      expect((await claimAll(store, at(9))).map(({ id }) => id)).toEqual([assets.id]);
    },
  },
  {
    id: 'completes with the entry stored after both targets confirmed the commands made when the identity was gone',
    async check({ store }) {
      await begin(store, 'erased', at(0), 'hash');
      const first = await confirmAll(store, at(0));
      await run(store.confirmIdentityDeletion('erased', at(3), at(20)));
      const second = await claimAll(store, at(3));
      expect(second.map(({ target }) => target)).toEqual(['assets', 'wallpapers']);
      expect(first.map(({ id }) => id)).not.toContain(second[0]?.id);
      for (const [index, command] of second.entries()) {
        expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: null });
        await confirm(store, command, at(4 + index), 2);
      }
      expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: null });
      expect(await record(store, at(5))).toMatchObject([{ closing: true }]);
      expect(await record(store, forever)).toEqual([]);
      expect(await run(store.receipt('hash'))).toEqual({
        deletedWallpapers: 2,
        assetsWithdrawn: true,
        identityDeleted: true,
        completedAt: at(5),
      });
    },
  },
  {
    id: 'waits for the first commands too when the identity was gone before they were confirmed',
    async check({ store }) {
      await begin(store, 'erased', at(0), 'hash');
      const early = await claimAll(store, at(0));
      await run(store.confirmIdentityDeletion('erased', at(1), at(20)));
      const known = new Set(early.map(({ id }) => id));
      const all = await claimAll(store, at(1));
      for (const command of all.filter(({ id }) => !known.has(id)))
        await confirm(store, command, at(2));
      expect(await record(store, at(2))).toEqual([]);
      for (const command of early) await confirm(store, command, at(3));
      await record(store, at(3));
      expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: at(3) });
    },
  },
  {
    id: 'completes when the last confirmations arrive together',
    async check({ store }) {
      for (let round = 0; round < 10; round++) {
        await begin(store, `erased-${round}`, at(0), `hash-${round}`);
        await run(store.confirmIdentityDeletion(`erased-${round}`, at(0), at(20)));
        const commands = await claimAll(store, at(0));
        await Promise.all(commands.map((command) => confirm(store, command, at(1))));
        await record(store, at(1));
        expect(await run(store.receipt(`hash-${round}`))).toMatchObject({ completedAt: at(1) });
      }
    },
  },
  {
    id: 'gives a refused command a new identity that is due later',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      const [assets, wallpapers] = await claimAll(store, at(0));
      if (!assets || !wallpapers) throw new Error('fixture commands missing');
      await confirm(store, wallpapers, at(0));
      expect(await run(store.replaceCommand(assets.id, at(5)))).toBe(true);
      expect(await run(store.replaceCommand(assets.id, at(5)))).toBe(false);
      expect(await claimAll(store, at(4))).toEqual([]);
      const [replacement] = await claimAll(store, at(5));
      expect(replacement).toMatchObject({ target: 'assets', profileId: 'erased' });
      expect(replacement?.id).not.toBe(assets.id);
      expect(await confirm(store, assets, at(6))).toBe(false);
    },
  },
  {
    id: 'correlates all commands of one erasure, and of no other',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      await begin(store, 'other', at(0));
      const first = await claimAll(store, at(0));
      const [refused] = first.filter(({ profileId }) => profileId === 'erased');
      await run(store.replaceCommand(refused?.id ?? '', at(1)));
      await run(store.confirmIdentityDeletion('erased', at(1), at(2)));
      const commands = [...first, ...(await claimAll(store, at(1)))];
      const correlations = (user: string) =>
        new Set(
          commands
            .filter(({ profileId }) => profileId === user)
            .map(({ correlationId }) => correlationId)
        );
      expect(correlations('erased').size).toBe(1);
      expect(correlations('other').size).toBe(1);
      expect(correlations('erased')).not.toEqual(correlations('other'));
    },
  },
  {
    id: 'gives every erasure of the same User unrelated command identities',
    async check({ store }) {
      const ids: string[] = [];
      for (let round = 0; round < 2; round++) {
        await begin(store, 'user_private', at(0));
        const [refused] = await claimAll(store, at(0));
        await run(store.replaceCommand(refused?.id ?? '', at(0)));
        await run(store.confirmIdentityDeletion('user_private', at(1), at(2)));
        const rest = await confirmAll(store, at(1));
        await record(store, at(1));
        ids.push(refused?.id ?? '', refused?.correlationId ?? '', ...rest.map(({ id }) => id));
        await run(store.removeExpired(at(2), at(0)));
      }
      expect(ids).toHaveLength(12);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter((id) => id.includes('private'))).toEqual([]);
    },
  },
  {
    id: 'opens one receipt with the newest tokens only',
    async check({ store }) {
      const tokens = Array.from({ length: receiptTokenLimit + 1 }, (_, index) => `hash-${index}`);
      for (const token of tokens) await begin(store, 'erased', at(0), token);
      await begin(store, 'other', at(0), 'other');
      const [command] = (await claimAll(store, at(0))).filter(
        ({ profileId, target }) => profileId === 'erased' && target === 'assets'
      );
      if (!command) throw new Error('fixture command missing');
      await confirm(store, command, at(0));
      const [oldest, ...newest] = tokens;
      expect(await run(store.receipt(oldest ?? ''))).toBeNull();
      for (const token of newest)
        expect(await run(store.receipt(token))).toMatchObject({ assetsWithdrawn: true });
      expect(await run(store.receipt('other'))).toMatchObject({ assetsWithdrawn: false });
      expect(await run(store.receipt('unknown'))).toBeNull();
    },
  },
  {
    id: 'keeps a fence until its closing ledger entry is stored, and an unfinished receipt for good',
    async check({ store, isErased }) {
      await begin(store, 'erased', at(0), 'hash');
      await run(store.confirmIdentityDeletion('erased', at(0), at(1)));
      await run(store.removeExpired(at(50), at(50)));
      expect(await isErased('erased')).toBe(true);
      expect(await run(store.receipt('hash'))).not.toBeNull();
      await confirmAll(store, at(51));
      await run(store.removeExpired(at(52), at(52)));
      expect(await isErased('erased')).toBe(true);
      await record(store, at(51));
      await run(store.removeExpired(at(52), at(50)));
      expect(await isErased('erased')).toBe(false);
      expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: at(51) });
      await run(store.removeExpired(at(52), at(51)));
      expect(await run(store.receipt('hash'))).toBeNull();
    },
  },
  {
    id: 'sends and deletes nothing before the first ledger entry is stored',
    async check({ store }) {
      await run(store.begin('erased', at(0)));
      const nothing = async () => {
        expect(await claimAll(store, at(9))).toEqual([]);
        expect(await run(store.claimIdentityDeletion(at(9), at(10)))).toBeNull();
      };
      await nothing();
      const entry = await run(store.claimLedgerEntry(at(0), at(1)));
      expect(entry).toEqual({ profileId: 'erased', startedAt: at(0), closing: false });
      await nothing();
      await run(store.postponeLedgerEntry('erased', at(3)));
      expect(await run(store.claimLedgerEntry(at(2), at(3)))).toBeNull();
      await nothing();
      expect(await record(store, at(3))).toEqual([entry]);
      expect(await claimAll(store, at(9))).toHaveLength(2);
      expect(await run(store.claimIdentityDeletion(at(9), at(10)))).not.toBeNull();
    },
  },
  {
    id: 'hands out a ledger entry once until its lease lapses, the one waiting longest first',
    async check({ store }) {
      await run(store.begin('second', at(1)));
      await run(store.begin('first', at(0)));
      const claim = (now: number) => run(store.claimLedgerEntry(at(now), at(now + 2)));
      expect(await claim(1)).toMatchObject({ profileId: 'first' });
      expect(await claim(1)).toMatchObject({ profileId: 'second' });
      expect(await claim(2)).toBeNull();
      expect(await claim(3)).not.toBeNull();
    },
  },
  {
    id: 'repeats the ledger entry of an open erasure',
    async check({ store }) {
      await run(store.begin('erased', at(0)));
      await record(store, at(0), at(5));
      expect(await record(store, at(4), at(9))).toEqual([]);
      expect(await record(store, at(5), at(9))).toEqual([
        { profileId: 'erased', startedAt: at(0), closing: false },
      ]);
    },
  },
  {
    id: 'asks for a closing entry when the last confirmation arrives while an earlier one is stored',
    async check({ store }) {
      await run(store.begin('erased', at(0), 'hash'));
      await record(store, at(0), at(1));
      await run(store.confirmIdentityDeletion('erased', at(1), at(20)));
      const early = await run(store.claimLedgerEntry(at(1), at(9)));
      if (!early) throw new Error('fixture entry missing');
      await confirmAll(store, at(1));
      await run(store.ledgerEntryStored(early, at(2), at(9)));
      expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: null });
      expect(await record(store, at(2))).toMatchObject([{ closing: true }]);
      expect(await run(store.receipt('hash'))).toMatchObject({ completedAt: at(2) });
    },
  },
  {
    id: 'replays an erasure that the restored database does not know',
    async check({ store, isErased }) {
      await run(store.replay({ profileId: 'erased', startedAt: at(0) }, at(5), at(20)));
      expect(await isErased('erased')).toBe(true);
      expect(await run(store.openCommands(['erased', 'other']))).toBe(2);
      expect(await run(store.openCommands(['other']))).toBe(0);
      expect(await run(store.openCommands([]))).toBe(0);
      expect(await claimAll(store, at(5))).toHaveLength(2);
      expect(await run(store.claimIdentityDeletion(at(5), at(6)))).toMatchObject({
        profileId: 'erased',
      });
      expect(await record(store, at(5))).toEqual([
        { profileId: 'erased', startedAt: at(0), closing: false },
      ]);
    },
  },
  {
    id: 'replays a complete erasure with new commands and a renewed fence, but keeps its receipt',
    async check({ store, isErased }) {
      await begin(store, 'erased', at(0), 'hash');
      await run(store.confirmIdentityDeletion('erased', at(0), at(10)));
      const before = await claimAll(store, at(0));
      for (const command of before) await confirm(store, command, at(1), 2);
      await record(store, at(1));
      const receipt = await run(store.receipt('hash'));
      expect(receipt).toMatchObject({ deletedWallpapers: 4, completedAt: at(1) });

      await run(store.replay({ profileId: 'erased', startedAt: at(0) }, at(9), at(20)));
      await run(store.removeExpired(at(10), at(0)));
      const again = await claimAll(store, at(9));
      expect(again.map(({ target }) => target)).toEqual(['assets', 'wallpapers']);
      const known = new Set(before.map(({ id }) => id));
      expect(again.filter(({ id }) => known.has(id))).toEqual([]);
      for (const command of again) await confirm(store, command, at(11), 2);
      expect(await record(store, at(11))).toMatchObject([{ closing: true }]);
      expect(await run(store.receipt('hash'))).toEqual(receipt);
      await run(store.removeExpired(at(19), at(0)));
      expect(await isErased('erased')).toBe(true);
      await run(store.removeExpired(at(20), at(0)));
      expect(await isErased('erased')).toBe(false);
    },
  },
  {
    id: 'never shortens a fence by a replay',
    async check({ store, isErased }) {
      await begin(store, 'erased', at(0));
      await run(store.confirmIdentityDeletion('erased', at(0), at(30)));
      await run(store.replay({ profileId: 'erased', startedAt: at(0) }, at(1), at(20)));
      await confirmAll(store, at(1));
      await record(store, at(1));
      await run(store.removeExpired(at(29), at(0)));
      expect(await isErased('erased')).toBe(true);
    },
  },
  {
    id: 'makes the waiting commands of an open erasure due again by a replay',
    async check({ store }) {
      await begin(store, 'erased', at(0));
      const [first] = await claimAll(store, at(0));
      await run(store.postponeCommand(first?.id ?? '', at(30)));
      await run(store.replay({ profileId: 'erased', startedAt: at(0) }, at(1), at(20)));
      const due = await claimAll(store, at(1));
      expect(due).toHaveLength(4);
      expect(due.map(({ id }) => id)).toContain(first?.id);
    },
  },
];

export function erasureStoreContract(
  fixture: () => ErasureStoreFixture | Promise<ErasureStoreFixture>
) {
  for (const { id, check } of cases)
    it(id, async () => {
      await check(await fixture());
    });
}
