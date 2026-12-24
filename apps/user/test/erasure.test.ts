import { Effect, Layer, ManagedRuntime } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ErasureFailure,
  ErasureStore,
  Erasures,
  erasuresLayer,
  IdentityDeletion,
} from '../src/capabilities/erasure/index.js';
import { controlledErasures } from './helpers/erasures.js';
import { controlledProfiles } from './helpers/profiles.js';
import { capabilityTests } from './helpers/tags.js';

const start = new Date('2040-01-01T00:00:00.000Z');
const offline = Effect.fail(new ErasureFailure({ operation: 'delete-identity', cause: 'offline' }));

function erasures(erase: IdentityDeletion['delete'] = () => Effect.void) {
  const controlled = controlledErasures();
  const deletions: string[] = [];
  const runtime = ManagedRuntime.make(
    erasuresLayer.pipe(
      Layer.provide(
        Layer.merge(
          Layer.succeed(ErasureStore, controlled.store),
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
  return {
    ...controlled,
    deletions,
    run: <A, E>(use: (service: Erasures) => Effect.Effect<A, E>) =>
      runtime.runPromise(Erasures.use(use)),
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
    expect(await test.run((e) => e.request({ profileId: 'owner' }))).toEqual({ _tag: 'Accepted' });
    expect(await test.isErased('owner')).toBe(true);
    expect(test.deletions).toEqual([]);
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 1, failed: 0 });
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 0, failed: 0 });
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
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 1, failed: 0 });
    await test.run((e) => e.identityDeleted('owner'));
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 0, failed: 0 });
  });

  it('retries a failed identity deletion with a growing delay of at most an hour', async () => {
    const test = erasures(() => offline);
    await test.run((e) => e.request({ profileId: 'owner' }));
    const advance = () => test.run((e) => e.deleteIdentities());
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
    await Effect.runPromise(
      test.store.claimIdentityDeletion(new Date(), new Date(Date.now() + 60_000))
    );
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 0, failed: 0 });
    later(60_000);
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 1, failed: 0 });
  });

  it('continues with other Users after one identity deletion fails', async () => {
    const test = erasures((profileId) => (profileId === 'first' ? offline : Effect.void));
    await test.run((e) => e.request({ profileId: 'first' }));
    later(1);
    await test.run((e) => e.request({ profileId: 'second' }));
    expect(await test.run((e) => e.deleteIdentities())).toEqual({ completed: 1, failed: 1 });
    expect(test.deletions).toEqual(['first', 'second']);
  });

  it('starts no further identity deletion once stopping', async () => {
    const test = erasures();
    await test.run((e) => e.request({ profileId: 'first' }));
    await test.run((e) => e.request({ profileId: 'second' }));
    expect(await test.run((e) => e.deleteIdentities(() => test.deletions.length > 0))).toEqual({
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
    await test.run((e) => e.deleteIdentities());
    later(14 * DAY - 1);
    await test.run((e) => e.removeExpired());
    expect(await test.isErased('owner')).toBe(true);
    later(1);
    await test.run((e) => e.removeExpired());
    expect(await test.isErased('owner')).toBe(false);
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
