import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ErasureCommand,
  ErasureFailure,
  Erasures,
  receiptTokenLimit,
} from '../src/capabilities/erasure/index.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { controlledProfiles } from './helpers/profiles.js';
import { capabilityTests, drivenAdapterIntegrationTests } from './helpers/tags.js';

const start = new Date('2040-01-01T00:00:00.000Z');
const offline = Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: 'offline' }));
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const DAY = 86_400_000;
const targets = (commands: readonly ErasureCommand[]) =>
  commands.map(({ target }) => target).sort();

describe('User erasure', drivenAdapterIntegrationTests, () => {
  const database = erasureDatabase();
  const erasures = database.wiredErasures;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('identity deletion and retention', () => {
    it('erases the authenticated User and deletes their identity', async () => {
      const test = await erasures();
      const outcome = await test.run((e) => e.request({ profileId: 'owner' }));
      expect(outcome).toMatchObject({ _tag: 'Accepted' });
      if (outcome._tag !== 'Accepted') throw new Error('expected Accepted');
      expect(Buffer.from(outcome.receiptToken, 'base64url')).toHaveLength(32);
      expect(outcome.receiptToken).toMatch(/^[\w-]{43}$/);
      expect(await test.isErased('owner')).toBe(true);
      expect(test.deletions).toEqual([]);
      expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
      expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
      expect(test.deletions).toEqual(['owner']);
    });

    it('rejects a request without an authenticated User', async () => {
      const test = await erasures();
      expect(await test.run((e) => e.request({ profileId: '' }))).toMatchObject({
        _tag: 'Rejected',
        reason: 'unauthorized',
      });
      expect(await test.isErased('')).toBe(false);
    });

    it('runs the same erasure when the identity provider reports the deletion', async () => {
      const test = await erasures();
      await test.run((e) => e.identityDeleted('owner'));
      expect(await test.isErased('owner')).toBe(true);
      expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
      await test.run((e) => e.identityDeleted('owner'));
      expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
    });

    it('retries a failed identity deletion with a growing delay of at most an hour', async () => {
      const test = await erasures(() => offline);
      await test.request('owner');
      const advance = () => test.deleteIdentities();
      expect(await advance()).toEqual({ completed: 0, failed: 1 });
      for (const delay of [1_000, 2_000, 4_000]) {
        later(delay - 1);
        expect(await advance()).toEqual({ completed: 0, failed: 0 });
        later(1);
        expect(await advance()).toEqual({ completed: 0, failed: 1 });
      }
      for (let attempt = 0; attempt < 12; attempt++) {
        later(3_600_000);
        expect(await advance()).toEqual({ completed: 0, failed: 1 });
      }
      expect(await test.isErased('owner')).toBe(true);
    });

    it('resumes an identity deletion that a crashed worker left claimed', async () => {
      let block = true;
      const started = Deferred.makeUnsafe<void>();
      const test = await erasures(() =>
        block
          ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
          : Effect.void
      );
      await test.request('owner');
      await test.recordDue();
      const fiber = test.runtime.runFork(Erasures.use((e) => e.deleteIdentities()));
      await Effect.runPromise(Deferred.await(started));
      await Effect.runPromise(Fiber.interrupt(fiber));
      block = false;
      expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
      later(60_000);
      expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
    });

    it('continues with other Users after one identity deletion fails', async () => {
      const test = await erasures((profileId) => (profileId === 'first' ? offline : Effect.void));
      await test.request('first');
      later(1);
      await test.request('second');
      expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 1 });
      expect(test.deletions).toEqual(['first', 'second']);
    });

    it('starts no further identity deletion once stopping', async () => {
      const test = await erasures();
      await test.request('first');
      await test.request('second');
      expect(await test.deleteIdentities(() => test.deletions.length > 0)).toEqual({
        completed: 1,
        failed: 0,
      });
    });

    it('never restarts a confirmed identity deletion while the fence holds', async () => {
      const test = await erasures();
      await test.request('owner');
      expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
      // Advance past the 60s claim lease so only identityDeleted = true prevents a re-claim.
      later(60_000);
      await test.request('owner');
      expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
      expect(test.deletions).toEqual(['owner']);
      expect(await test.isErased('owner')).toBe(true);
    });

    it('keeps the fence for 14 days after the identity is gone', async () => {
      const test = await erasures();
      await test.request('owner');
      later(30 * DAY);
      await test.run((e) => e.removeExpired());
      expect(await test.isErased('owner')).toBe(true);
      await test.deleteIdentities();
      await test.dispatch();
      for (const command of test.sent) await test.confirm(command);
      await test.recordDue();
      later(14 * DAY - 1);
      await test.run((e) => e.removeExpired());
      expect(await test.isErased('owner')).toBe(true);
      later(1);
      await test.run((e) => e.removeExpired());
      expect(await test.isErased('owner')).toBe(false);
    });
  });

  describe('across services and receipts', () => {
    it('completes only after both services confirm again once the identity is gone', async () => {
      const test = await erasures();
      const token = await test.request();
      expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
      const first = test.sent.splice(0);
      expect(targets(first)).toEqual(['assets', 'wallpapers']);
      for (const command of first) expect(command.profileId).toBe('owner');
      const [assets, wallpapers] = [...first].sort((a, b) => a.target.localeCompare(b.target));
      if (!assets || !wallpapers) throw new Error('fixture commands missing');
      expect(await test.confirm({ ...assets, target: 'wallpapers' }, 9)).toBe('ignored');
      expect(await test.confirm(wallpapers, 3)).toBe('applied');
      expect(await test.confirm(wallpapers, 3)).toBe('ignored');
      expect(await test.confirm(assets)).toBe('applied');
      expect(await test.receipt(token)).toEqual({
        deletedWallpapers: 3,
        assetsWithdrawn: true,
        identityDeleted: false,
        completedAt: null,
      });

      await test.deleteIdentities();
      expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
      const second = test.sent.splice(0);
      expect(targets(second)).toEqual(['assets', 'wallpapers']);
      expect(second.map(({ id }) => id)).not.toEqual(expect.arrayContaining([first[0]?.id]));
      expect(await test.receipt(token)).toMatchObject({ identityDeleted: true, completedAt: null });
      for (const command of second) await test.confirm(command);
      expect(await test.receipt(token)).toMatchObject({ completedAt: null });
      await test.recordDue();
      expect(await test.receipt(token)).toMatchObject({ deletedWallpapers: 3, completedAt: start });
      later(DAY);
      expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
    });

    it('waits for the first commands too when the identity was gone before they were confirmed', async () => {
      const test = await erasures();
      const token = await test.request();
      await test.dispatch();
      const early = test.sent.splice(0);
      await test.deleteIdentities();
      await test.dispatch();
      const laterCommands = test.sent.splice(0);
      for (const command of laterCommands) await test.confirm(command);
      expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
      expect(await test.receipt(token)).toMatchObject({ completedAt: null });
      for (const command of early) await test.confirm(command);
      expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
      expect(await test.receipt(token)).toMatchObject({ completedAt: start });
    });

    it('completes when the last confirmations arrive together', async () => {
      const test = await erasures();
      for (let round = 0; round < 10; round++) {
        const token = await test.request(`erased-${round}`);
        await test.deleteIdentities();
        await test.dispatch();
        await Promise.all(test.sent.splice(0).map((command) => test.confirm(command)));
        await test.recordDue();
        expect(await test.receipt(token)).toMatchObject({ completedAt: start });
      }
    });

    it('sends a command again until it is confirmed, ever less often but at least every 6 hours', async () => {
      const test = await erasures();
      await test.request();
      await test.dispatch();
      const [asset] = test.sent.filter(({ target }) => target === 'assets');
      const [wallpaper] = test.sent.splice(0).filter(({ target }) => target === 'wallpapers');
      if (!asset || !wallpaper) throw new Error('fixture commands missing');
      await test.confirm(wallpaper);
      for (const minutes of [1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360]) {
        later(minutes * 60_000 - 1);
        expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
        later(1);
        expect(await test.dispatch()).toEqual({ completed: 1, failed: 0 });
      }
      expect(new Set(test.sent.map(({ id }) => id))).toEqual(new Set([asset.id]));
      expect(new Set(test.sent.map(({ attempts }) => attempts)).size).toBe(11);
    });

    it('tries an undeliverable command again soon and still delivers the others', async () => {
      const test = await erasures(undefined, ({ target }) =>
        target === 'assets' ? offline : Effect.void
      );
      await test.request();
      expect(await test.dispatch()).toEqual({ completed: 1, failed: 1 });
      later(29_999);
      expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
      later(1);
      expect(await test.dispatch()).toEqual({ completed: 0, failed: 1 });
    });

    it('never sends a command that another worker is sending', async () => {
      let others = 1;
      const test = await erasures(undefined, () =>
        Effect.promise(async () => {
          if (others-- > 0) await test.dispatch();
        })
      );
      await test.request();
      await test.dispatch();
      expect(targets(test.sent)).toEqual(['assets', 'wallpapers']);
    });

    it('starts no further command once stopping', async () => {
      const test = await erasures();
      await test.request();
      expect(await test.dispatch(() => test.sent.length > 0)).toEqual({ completed: 1, failed: 0 });
    });

    it('asks again with a new command an hour after a refusal', async () => {
      const test = await erasures();
      await test.request();
      await test.dispatch();
      const [refused] = test.sent.splice(0).filter(({ target }) => target === 'assets');
      if (!refused) throw new Error('fixture command missing');
      expect(await test.refused(refused.id)).toBe('applied');
      expect(await test.refused(refused.id)).toBe('ignored');
      expect(await test.confirm(refused)).toBe('ignored');
      later(3_599_999);
      await test.dispatch();
      expect(targets(test.sent)).not.toContain('assets');
      later(1);
      await test.dispatch();
      const [next] = test.sent.filter(({ target }) => target === 'assets');
      expect(next?.id).not.toBe(refused.id);
      expect(next?.correlationId).toBe(refused.correlationId);
    });

    it('correlates all commands of one erasure and gives re-erasures unrelated identities', async () => {
      const test = await erasures();
      const ids: string[] = [];
      for (let round = 0; round < 2; round++) {
        await test.request('user_private');
        await test.dispatch();
        const [refused, other] = test.sent.splice(0);
        if (!refused || !other) throw new Error('fixture commands missing');
        await test.refused(refused.id);
        await test.confirm(other);
        await test.deleteIdentities();
        later(3_600_000);
        await test.dispatch();
        const rest = test.sent.splice(0);
        for (const command of rest) await test.confirm(command);
        await test.recordDue();
        const correlations = new Set([refused, other, ...rest].map((c) => c.correlationId));
        expect(correlations.size).toBe(1);
        ids.push(refused.id, refused.correlationId, other.id, ...rest.map(({ id }) => id));
        later(14 * DAY);
        await test.run((e) => e.removeExpired());
      }
      expect(ids).toHaveLength(12);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter((id) => id.includes('private'))).toEqual([]);
    });

    it('runs an erasure that started at the identity provider, and lets the User open its receipt', async () => {
      const test = await erasures();
      await test.run((e) => e.identityDeleted('owner'));
      await test.dispatch();
      for (const command of test.sent.splice(0)) await test.confirm(command, 2);
      const token = await test.request();
      expect(await test.receipt(token)).toMatchObject({
        deletedWallpapers: 2,
        assetsWithdrawn: true,
      });
    });

    it('opens one receipt with the newest tokens only', async () => {
      const test = await erasures();
      const tokens: string[] = [];
      for (let count = 0; count <= receiptTokenLimit; count++) tokens.push(await test.request());
      const other = await test.request('other');
      await test.dispatch();
      const [asset] = test.sent.filter(
        ({ profileId, target }) => profileId === 'owner' && target === 'assets'
      );
      if (!asset) throw new Error('fixture command missing');
      await test.confirm(asset);
      const [oldest, ...newest] = tokens;
      expect(new Set(tokens).size).toBe(receiptTokenLimit + 1);
      expect(await test.receipt(oldest ?? '')).toBeNull();
      for (const token of newest)
        expect(await test.receipt(token)).toMatchObject({ assetsWithdrawn: true });
      expect(await test.receipt(other)).toMatchObject({ assetsWithdrawn: false });
    });

    it('keeps the receipt for 14 days after completion, however long the erasure took', async () => {
      const test = await erasures();
      const token = await test.request();
      later(100 * DAY);
      await test.run((e) => e.removeExpired());
      expect(await test.receipt(token)).not.toBeNull();
      await test.deleteIdentities();
      await test.dispatch();
      for (const command of test.sent) await test.confirm(command);
      await test.recordDue();
      later(14 * DAY - 1);
      await test.run((e) => e.removeExpired());
      expect(await test.receipt(token)).toMatchObject({ identityDeleted: true });
      later(1);
      expect(await test.receipt(token)).toBeNull();
      await test.run((e) => e.removeExpired());
      // Stepping back inside the visibility window proves the row itself was deleted.
      later(-1);
      expect(await test.receipt(token)).toBeNull();
    });

    it.each([
      '',
      'short',
      `${'a'.repeat(43)}a`,
      `${'a'.repeat(42)}/`,
      `${'a'.repeat(42)}é`,
      'a'.repeat(43),
    ])('returns null for unknown or malformed token %j', async (token) => {
      const test = await erasures();
      await test.request();
      expect(await test.receipt(token)).toBeNull();
    });
  });
});

describe('erased Profiles', capabilityTests, () => {
  it('refuses to recreate an erased Profile without consulting the identity provider', async () => {
    const test = controlledProfiles();
    await test.ensure();
    test.erase('owner');
    const reads = test.identityReads.length;
    expect(await test.run((profiles) => profiles.ensure({ profileId: 'owner' }))).toMatchObject({
      _tag: 'Rejected',
      reason: 'profile-erased',
    });
    expect(test.identityReads).toHaveLength(reads);
  });
  it('refuses to create a Profile erased during its identity lookup', async () => {
    const test = controlledProfiles();
    const identity = { displayName: 'Ada', firstName: null, lastName: null };
    test.setIdentity('owner', {
      ...identity,
      get displayName() {
        test.erase('owner');
        return 'Ada';
      },
    });
    expect(await test.run((profiles) => profiles.ensure({ profileId: 'owner' }))).toMatchObject({
      _tag: 'Rejected',
      reason: 'profile-erased',
    });
    expect(test.creations).toHaveLength(1);
  });
});
