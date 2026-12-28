import { Deferred, Effect, Fiber } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ErasureFailure, Erasures } from '../src/capabilities/erasure/index.js';
import { erasureDatabase } from './helpers/erasure-database.js';
import { drivenAdapterIntegrationTests } from './helpers/tags.js';

const start = new Date('2040-01-01T00:00:00.000Z');
const offline = Effect.fail(new ErasureFailure({ operation: 'record-entry', cause: 'offline' }));
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
const DAY = 86_400_000;

describe('User erasure ledger coordination', drivenAdapterIntegrationTests, () => {
  const database = erasureDatabase();
  const erasures = database.wiredErasures;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: start });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores the Profile ID and the start before anything is sent or deleted elsewhere', async () => {
    let available = false;
    const test = await erasures(undefined, undefined, () => (available ? Effect.void : offline));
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
    const test = await erasures();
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

  it('keeps a fence while commands are open or the closing ledger entry is missing, and an unfinished receipt for good', async () => {
    const test = await erasures();
    const token = await test.request();
    await test.deleteIdentities();
    // Past the 14d fence expiry while commands are still open.
    later(50 * DAY);
    await test.run((e) => e.removeExpired());
    expect(await test.isErased('owner')).toBe(true);
    expect(await test.receipt(token)).toMatchObject({ identityDeleted: true, completedAt: null });

    // Confirm every open command, but do not store the closing ledger entry yet.
    await test.dispatch();
    for (const command of test.sent.splice(0)) await test.confirm(command);
    later(DAY);
    await test.run((e) => e.removeExpired());
    expect(await test.isErased('owner')).toBe(true);
    expect(await test.receipt(token)).toMatchObject({ completedAt: null });

    // Store the closing ledger entry; the expired fence now drops while the completed receipt stays 14d.
    const completedAt = new Date(Date.now());
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
    await test.run((e) => e.removeExpired());
    expect(await test.isErased('owner')).toBe(false);
    expect(await test.receipt(token)).toMatchObject({ completedAt });

    later(14 * DAY);
    await test.run((e) => e.removeExpired());
    later(-1);
    expect(await test.receipt(token)).toBeNull();
  });

  it('asks for a closing entry when the last confirmation arrives while an earlier one is stored', async () => {
    let confirmMidWrite = false;
    const test = await erasures(undefined, undefined, () =>
      Effect.promise(async () => {
        if (!confirmMidWrite) return;
        confirmMidWrite = false;
        for (const command of test.sent.splice(0)) await test.confirm(command);
      })
    );
    const token = await test.request();
    await test.deleteIdentities();
    await test.dispatch();
    later(DAY);
    const expectedCompletedAt = new Date(start.getTime() + DAY);
    confirmMidWrite = true;
    const before = test.ledger.length;
    expect(await test.recordDue(() => test.ledger.length > before)).toEqual({
      completed: 1,
      failed: 0,
    });
    expect(await test.receipt(token)).toMatchObject({ completedAt: null });
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
    expect(await test.receipt(token)).toMatchObject({ completedAt: expectedCompletedAt });
  });

  it('stops at the first failure and tries the other entries first after that', async () => {
    const test = await erasures(undefined, undefined, () =>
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

  it('never stores an entry that another worker is storing', async () => {
    let others = 1;
    const test = await erasures(undefined, undefined, () =>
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
    const test = await erasures();
    await test.request('first');
    await test.request('second');
    expect(await test.recordDue(() => test.ledger.length > 0)).toEqual({
      completed: 1,
      failed: 0,
    });
  });

  it('stores an entry again that a crashed worker left claimed', async () => {
    let block = true;
    const started = Deferred.makeUnsafe<void>();
    const test = await erasures(undefined, undefined, () =>
      block ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void
    );
    await test.request('owner');
    const fiber = test.runtime.runFork(Erasures.use((e) => e.recordDue()));
    await Effect.runPromise(Deferred.await(started));
    await Effect.runPromise(Fiber.interrupt(fiber));
    block = false;
    expect(await test.recordDue()).toEqual({ completed: 0, failed: 0 });
    later(60_000);
    expect(await test.recordDue()).toEqual({ completed: 1, failed: 0 });
  });

  it('sends a command again that a crashed worker left claimed', async () => {
    let block = true;
    const started = Deferred.makeUnsafe<void>();
    const test = await erasures(undefined, () =>
      block ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)) : Effect.void
    );
    await test.request('owner');
    await test.recordDue();
    const fiber = test.runtime.runFork(Erasures.use((e) => e.sendDue()));
    await Effect.runPromise(Deferred.await(started));
    await Effect.runPromise(Fiber.interrupt(fiber));
    block = false;
    expect(await test.dispatch()).toEqual({ completed: 1, failed: 0 });
    later(60_000);
    expect(await test.dispatch()).toEqual({ completed: 2, failed: 0 });
  });
});
