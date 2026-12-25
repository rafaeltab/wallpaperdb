import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ErasureCommand,
  ErasureCommands,
  ErasureDispatch,
  ErasureFailure,
  ErasureLedger,
  ErasureResults,
  ErasureStore,
  Erasures,
  erasureDispatchLayer,
  erasureResultsLayer,
  erasuresLayer,
  IdentityDeletion,
  type LedgerEntry,
  ReceiptTokens,
} from '../src/capabilities/erasure/index.js';
import { controlledErasures } from './helpers/erasures.js';
import { controlledProfiles } from './helpers/profiles.js';
import { capabilityTests } from './helpers/tags.js';

const start = new Date('2040-01-01T00:00:00.000Z');
const offline = Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: 'offline' }));

function erasures(
  erase: IdentityDeletion['delete'] = () => Effect.void,
  deliver: ErasureCommands['send'] = () => Effect.void,
  record: ErasureLedger['record'] = () => Effect.void
) {
  const controlled = controlledErasures();
  const deletions: string[] = [];
  const sent: ErasureCommand[] = [];
  const ledger: LedgerEntry[] = [];
  let issued = 0;
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(erasuresLayer, erasureDispatchLayer, erasureResultsLayer).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ErasureStore, controlled.store),
          Layer.succeed(ReceiptTokens, {
            issue: () =>
              Effect.sync(() => {
                const token = `token-${++issued}`;
                return { token, hash: `hash of ${token}` };
              }),
            hash: (token) => (token.startsWith('token-') ? `hash of ${token}` : null),
          }),
          Layer.succeed(ErasureCommands, {
            send: (command) =>
              Effect.suspend(() => {
                sent.push(command);
                return deliver(command);
              }),
          }),
          Layer.succeed(ErasureLedger, {
            record: (entry) =>
              Effect.suspend(() => {
                ledger.push(entry);
                return record(entry);
              }),
          }),
          Layer.succeed(IdentityDeletion, {
            delete: (profileId) =>
              Effect.suspend(() => {
                deletions.push(profileId);
                return erase(profileId);
              }),
          })
        )
      )
    )
  );
  const run = <A, E>(use: (service: Erasures) => Effect.Effect<A, E>) =>
    runtime.runPromise(Erasures.use(use));
  const results = <A, E>(use: (service: ErasureResults) => Effect.Effect<A, E>) =>
    runtime.runPromise(ErasureResults.use(use));
  const recordDue = (isStopping?: () => boolean) =>
    runtime.runPromise(ErasureDispatch.use((dispatch) => dispatch.recordDue(isStopping)));
  return {
    ...controlled,
    deletions,
    sent,
    run,
    results,
    ledger,
    recordDue,
    dispatch: async (isStopping?: () => boolean) => {
      await recordDue();
      return runtime.runPromise(ErasureDispatch.use((dispatch) => dispatch.sendDue(isStopping)));
    },
    deleteIdentities: async (isStopping?: () => boolean) => {
      await recordDue();
      return run((e) => e.deleteIdentities(isStopping));
    },
    confirm: ({ id: commandId, target }: ErasureCommand, deletedWallpapers = 0) =>
      results((service) =>
        service.confirmed(
          target === 'wallpapers' ? { commandId, target, deletedWallpapers } : { commandId, target }
        )
      ),
    request: async (profileId = 'owner') => {
      const outcome = await run((e) => e.request({ profileId }));
      if (outcome._tag !== 'Accepted') throw new Error(outcome.reason);
      return outcome.receiptToken;
    },
    receipt: (token: string) => run((e) => e.receipt(token)),
  };
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const DAY = 86_400_000;

describe('User erasure', capabilityTests, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('erases the authenticated User and deletes their identity', async () => {
    const test = erasures();
    expect(await test.run((e) => e.request({ profileId: 'owner' }))).toEqual({
      _tag: 'Accepted',
      receiptToken: 'token-1',
    });
    expect(await test.isErased('owner')).toBe(true);
    expect(test.deletions).toEqual([]);
    expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
    expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
    expect(test.deletions).toEqual(['owner']);
  });

  it('rejects a request without an authenticated User', async () => {
    const test = erasures();
    expect(await test.run((e) => e.request({ profileId: '' }))).toMatchObject({
      _tag: 'Rejected',
      reason: 'unauthorized',
    });
    expect(await test.isErased('')).toBe(false);
  });

  it('runs the same erasure when the identity provider reports the deletion', async () => {
    const test = erasures();
    await test.run((e) => e.identityDeleted('owner'));
    expect(await test.isErased('owner')).toBe(true);
    expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
    await test.run((e) => e.identityDeleted('owner'));
    expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
  });

  it('retries a failed identity deletion with a growing delay of at most an hour', async () => {
    const test = erasures(() => offline);
    await test.run((e) => e.request({ profileId: 'owner' }));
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
    const test = erasures();
    await test.run((e) => e.request({ profileId: 'owner' }));
    await test.recordDue();
    await Effect.runPromise(
      test.store.claimIdentityDeletion(new Date(), new Date(Date.now() + 60_000))
    );
    expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
    later(60_000);
    expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
  });

  it('continues with other Users after one identity deletion fails', async () => {
    const test = erasures((profileId) => (profileId === 'first' ? offline : Effect.void));
    await test.run((e) => e.request({ profileId: 'first' }));
    later(1);
    await test.run((e) => e.request({ profileId: 'second' }));
    expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 1 });
    expect(test.deletions).toEqual(['first', 'second']);
  });

  it('starts no further identity deletion once stopping', async () => {
    const test = erasures();
    await test.run((e) => e.request({ profileId: 'first' }));
    await test.run((e) => e.request({ profileId: 'second' }));
    expect(await test.deleteIdentities(() => test.deletions.length > 0)).toEqual({
      completed: 1,
      failed: 0,
    });
  });

  it('keeps the fence for 14 days after the identity is gone', async () => {
    const test = erasures();
    await test.run((e) => e.request({ profileId: 'owner' }));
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

describe('User erasure across services', capabilityTests, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const targets = (commands: readonly ErasureCommand[]) =>
    commands.map(({ target }) => target).sort();

  it('completes only after both services confirm again once the identity is gone', async () => {
    const test = erasures();
    const token = await test.request();
    expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
    const first = test.sent.splice(0);
    expect(targets(first)).toEqual(['assets', 'wallpapers']);
    for (const command of first) expect(command.profileId).toBe('owner');
    for (const command of first) expect(await test.confirm(command, 3)).toBe('applied');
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

  it('sends a command again until it is confirmed, ever less often but at least every 6 hours', async () => {
    const test = erasures();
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
    const test = erasures(undefined, ({ target }) => (target === 'assets' ? offline : Effect.void));
    await test.request();
    expect(await test.dispatch()).toEqual({ completed: 1, failed: 1 });
    later(29_999);
    expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
    later(1);
    expect(await test.dispatch()).toEqual({ completed: 0, failed: 1 });
  });

  it('never sends a command that another worker is sending', async () => {
    let others = 1;
    const test = erasures(undefined, () =>
      Effect.promise(async () => {
        if (others-- > 0) await test.dispatch();
      })
    );
    await test.request();
    await test.dispatch();
    expect(targets(test.sent)).toEqual(['assets', 'wallpapers']);
  });

  it('sends a command that a crashed worker left claimed', async () => {
    const test = erasures();
    await test.request();
    await test.recordDue();
    for (const _target of ['assets', 'wallpapers'])
      await Effect.runPromise(test.store.claimCommand(new Date(), new Date(Date.now() + 60_000)));
    expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
    later(60_000);
    expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
  });

  it('starts no further command once stopping', async () => {
    const test = erasures();
    await test.request();
    expect(await test.dispatch(() => test.sent.length > 0)).toEqual({ completed: 1, failed: 0 });
  });

  it('asks again with a new command an hour after a refusal', async () => {
    const test = erasures();
    await test.request();
    await test.dispatch();
    const [refused] = test.sent.splice(0).filter(({ target }) => target === 'assets');
    if (!refused) throw new Error('fixture command missing');
    expect(await test.results((r) => r.refused(refused.id))).toBe('applied');
    expect(await test.results((r) => r.refused(refused.id))).toBe('ignored');
    expect(await test.confirm(refused)).toBe('ignored');
    later(3_599_999);
    await test.dispatch();
    expect(targets(test.sent)).not.toContain('assets');
    later(1);
    await test.dispatch();
    const [next] = test.sent.filter(({ target }) => target === 'assets');
    expect(next?.id).not.toBe(refused.id);
    expect(next).toBeDefined();
  });

  it('runs an erasure that started at the identity provider, and lets the User open its receipt', async () => {
    const test = erasures();
    await test.run((e) => e.identityDeleted('owner'));
    await test.dispatch();
    for (const command of test.sent.splice(0)) await test.confirm(command, 2);
    const token = await test.request();
    expect(await test.receipt(token)).toMatchObject({
      deletedWallpapers: 2,
      assetsWithdrawn: true,
    });
  });

  it('gives a repeated request another token for the same receipt', async () => {
    const test = erasures();
    const lost = await test.request();
    const token = await test.request();
    expect(token).not.toBe(lost);
    await test.dispatch();
    expect(test.sent).toHaveLength(2);
    for (const command of test.sent) await test.confirm(command, 1);
    const receipt = await test.receipt(token);
    expect(receipt).toMatchObject({ deletedWallpapers: 1 });
    expect(await test.receipt(lost)).toEqual(receipt);
  });

  it('keeps the receipt for 14 days after completion, however long the erasure took', async () => {
    const test = erasures();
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
    expect(await Effect.runPromise(test.store.receipt(`hash of ${token}`))).toBeNull();
  });

  it('answers unknown and impossible tokens alike', async () => {
    const test = erasures();
    await test.request();
    expect(await test.receipt('token-unknown')).toBeNull();
    expect(await test.receipt('impossible')).toBeNull();
  });
});

describe('User erasure ledger', capabilityTests, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores the Profile ID and the start before anything is sent or deleted elsewhere', async () => {
    let available = false;
    const test = erasures(undefined, undefined, () => (available ? Effect.void : offline));
    await test.request();
    later(5);
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 1 });
    expect(await test.dispatch()).toEqual({ completed: 0, failed: 0 });
    expect(await test.deleteIdentities()).toEqual({ completed: 0, failed: 0 });
    expect(test.sent).toEqual([]);
    expect(test.deletions).toEqual([]);
    available = true;
    later(29_999);
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
    later(1);
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
    expect(test.ledger).toEqual([
      { profileId: 'owner', startedAt: start },
      { profileId: 'owner', startedAt: start },
    ]);
    expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
    expect(await test.deleteIdentities()).toEqual({ completed: 1, failed: 0 });
  });

  it('repeats the entry of an open erasure every day and stops with a closing entry', async () => {
    const test = erasures();
    await test.request();
    for (let day = 1; day <= 3; day++) {
      expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
      later(DAY - 1);
      expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
      later(1);
    }
    await test.deleteIdentities();
    await test.dispatch();
    for (const command of test.sent) await test.confirm(command);
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
    later(30 * DAY);
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
    expect(test.ledger).toHaveLength(5);
  });

  it('stops at the first failure and tries the other entries first after that', async () => {
    const test = erasures(undefined, undefined, () =>
      test.ledger.length > 1 ? Effect.void : offline
    );
    for (const profileId of ['first', 'second', 'third']) {
      await test.request(profileId);
      later(1);
    }
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 1 });
    expect(await test.recordDue()).toEqual({ completed: 2, failed: 0 });
    expect(test.ledger.map(({ profileId }) => profileId)).toEqual(['first', 'second', 'third']);
  });

  it('stores an entry again that a crashed worker left claimed', async () => {
    const test = erasures();
    await test.request();
    await Effect.runPromise(test.store.claimLedgerEntry(new Date(), new Date(Date.now() + 60_000)));
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
    later(60_000);
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
  });

  it('never stores an entry that another worker is storing', async () => {
    let others = 1;
    const test = erasures(undefined, undefined, () =>
      Effect.promise(async () => {
        later(59_999);
        if (others-- > 0) await test.recordDue();
      })
    );
    await test.request();
    await test.recordDue();
    expect(test.ledger).toHaveLength(1);
  });

  it('stores no further entry once stopping', async () => {
    const test = erasures();
    await test.request('first');
    await test.request('second');
    expect(await test.recordDue(() => test.ledger.length > 0)).toEqual({ completed: 1, failed: 0 });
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
