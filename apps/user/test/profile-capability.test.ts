import type { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ProfileOutcome,
  Profiles,
  ProfileUnavailable,
} from '../src/capabilities/profile/index.js';
import { controlledProfiles } from './helpers/profiles.js';
import { capabilityTests } from './helpers/tags.js';

function accepted(result: ProfileOutcome) {
  if (result._tag !== 'Success') throw new Error(result.message);
  return result.profile;
}
const principal = { profileId: 'owner' };
const anonymous = { profileId: '' };
const identity = (displayName: string | null) => ({ displayName, firstName: null, lastName: null });
const pictured = { ...identity('Ada'), imageUrl: 'https://images.example/ada.png' };
type Command = (profiles: Profiles) => Effect.Effect<ProfileOutcome, ProfileUnavailable>;
const at = (date: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(date));
};
afterEach(() => vi.useRealTimers());

describe('Profiles capability', capabilityTests, () => {
  it('keeps the generated avatar unchanged when there is no custom picture or pending attachment', async () => {
    const test = controlledProfiles();
    const before = await test.ensure();

    expect(await test.run((p) => p.adoptPicture(principal, null, 1))).toEqual({
      _tag: 'Success',
      profile: before,
    });
    expect(test.transitions.map((entry) => entry.mutation.type)).toEqual(['created']);
  });
  it('rejects anonymous picture removal while preserving a pending attachment', async () => {
    const test = controlledProfiles();
    await test.ensure();
    test.beginAttachment('owner');

    expect(await test.run((p) => p.adoptPicture({ profileId: '' }, null, 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'unauthorized',
    });
    expect(test.transitions.map((entry) => entry.mutation.type)).toEqual(['created']);
    expect(await test.run((p) => p.adoptPicture(principal, null, 1))).toMatchObject({
      _tag: 'Success',
      profile: { version: 2, pictureAssetId: null },
    });
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'picture',
      asset: null,
      source: 'remove',
    });
  });
  it('keeps picture removal unchanged after an accepted details edit fences pending attachment', async () => {
    const test = controlledProfiles();
    await test.ensure();
    test.beginAttachment('owner');
    expect(
      await test.run((p) => p.updateDetails(principal, { displayName: 'Ada Lovelace' }, 1))
    ).toMatchObject({ _tag: 'Success', profile: { version: 2 } });
    expect(await test.run((p) => p.adoptPicture(principal, null, 2))).toMatchObject({
      _tag: 'Success',
      profile: { version: 2, pictureAssetId: null },
    });
    expect(test.transitions.map((entry) => entry.mutation.type)).toEqual(['created', 'details']);
  });
  it('removes a pending initial attachment even when the current picture is already empty', async () => {
    const test = controlledProfiles();
    await test.ensure();
    test.beginAttachment('owner');
    expect(await test.run((p) => p.adoptPicture(principal, null, 2))).toMatchObject({
      _tag: 'Rejected',
      reason: 'version-conflict',
    });
    expect(await test.run((p) => p.adoptPicture(principal, null, 1))).toMatchObject({
      _tag: 'Success',
      profile: { version: 2, pictureAssetId: null },
    });
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'picture',
      asset: null,
      source: 'remove',
    });
    expect(await test.run((p) => p.adoptPicture(principal, null, 2))).toMatchObject({
      _tag: 'Success',
      profile: { version: 2, pictureAssetId: null },
    });
  });
  it('keeps a collision suffix within minimum length after trimming its stem', async () => {
    const test = controlledProfiles({ profileHandleMinLength: 10, profileHandleMaxLength: 10 });
    const identity = { displayName: 'Ab Cd Efgh', firstName: null, lastName: null };
    expect((await test.ensure('first', identity)).handle).toBe('ab-cd-efgh');
    const second = await test.ensure('second', identity);
    expect(second.handle).toHaveLength(10);
    expect(second.handle).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(second.handle).not.toBe('ab-cd-efgh');
  });
  it('keeps a generated handle inside the configured minimum when truncation removes a trailing hyphen', async () => {
    const test = controlledProfiles({ profileHandleMinLength: 3, profileHandleMaxLength: 3 });
    test.setIdentity('owner', { displayName: 'Ab cd', firstName: null, lastName: null });
    expect(await test.run((profiles) => profiles.ensure({ profileId: 'owner' }))).toMatchObject({
      _tag: 'Success',
      profile: { handle: 'ab0' },
    });
  });
  it('normalizes changed details once and preserves the version on a repeated no-op', async () => {
    const test = controlledProfiles();
    await test.ensure();
    expect(
      await test.run((profiles) =>
        profiles.updateDetails({ profileId: 'owner' }, { displayName: '  Ada   Lovelace ' }, 1)
      )
    ).toMatchObject({ _tag: 'Success', profile: { displayName: 'Ada Lovelace', version: 2 } });
    expect(
      await test.run((profiles) =>
        profiles.updateDetails({ profileId: 'owner' }, { displayName: 'Ada Lovelace' }, 2)
      )
    ).toMatchObject({ _tag: 'Success', profile: { version: 2 } });
    expect(
      test.transitions
        .filter((entry) => entry.mutation.type !== 'created')
        .map((entry) => entry.mutation)
    ).toEqual([{ type: 'details', displayName: 'Ada Lovelace', biographyMarkdown: '' }]);
  });
  it('rejects a stale command even when its values would be unchanged', async () => {
    const test = controlledProfiles();
    await test.ensure();
    expect(
      await test.run((profiles) =>
        profiles.updateDetails({ profileId: 'owner' }, { displayName: 'Ada' }, 2)
      )
    ).toMatchObject({ _tag: 'Rejected', reason: 'version-conflict' });
    expect(
      test.transitions
        .filter((entry) => entry.mutation.type !== 'created')
        .map((entry) => entry.mutation)
    ).toEqual([]);
  });
  it('rejects a blank display name before persistence', async () => {
    const test = controlledProfiles();
    await test.ensure();
    expect(
      await test.run((profiles) =>
        profiles.updateDetails({ profileId: 'owner' }, { displayName: '  ' }, 1)
      )
    ).toEqual({
      _tag: 'Rejected',
      reason: 'invalid-display-name',
      message: 'Display name must not be blank',
    });
  });
  it('creates the authenticated owner with normalized identity and a public handle', async () => {
    const test = controlledProfiles();
    test.setIdentity('owner', {
      displayName: null,
      firstName: '  Ada ',
      lastName: ' Lovelace  ',
      imageUrl: null,
    });
    expect(await test.run((profiles) => profiles.ensure({ profileId: 'owner' }))).toMatchObject({
      _tag: 'Success',
      profile: { id: 'owner', displayName: 'Ada Lovelace', handle: 'ada-lovelace' },
    });
    expect(test.creations).toEqual([
      expect.objectContaining({
        profileId: 'owner',
        displayName: 'Ada Lovelace',
        handle: 'ada-lovelace',
        imageUrl: null,
      }),
    ]);
  });

  it('keeps existing owner state without fetching identity or creating another occurrence', async () => {
    const test = controlledProfiles();
    const first = await test.ensure();
    test.setIdentity('owner', identity('Changed'));
    expect(await test.ensure()).toEqual(first);
    expect(test.identityReads).toEqual(['owner']);
    expect(test.transitions).toHaveLength(1);
  });
  it('prioritizes full identity name and produces a stable fallback', async () => {
    const test = controlledProfiles();
    const full = await test.ensure('full', {
      displayName: null,
      firstName: 'Grace',
      lastName: 'Hopper',
    });
    expect(full).toMatchObject({ displayName: 'Grace Hopper', handle: 'grace-hopper' });
    const fallback = await test.ensure('fallback', identity(null));
    expect(fallback.displayName).toMatch(
      /^(quiet|bright|silver|wild) (aurora|canvas|horizon|pixel)$/
    );
    expect(fallback.handle).toBe(fallback.displayName.replace(' ', '-'));
    expect((await controlledProfiles().ensure('fallback', identity(null))).displayName).toBe(
      fallback.displayName
    );
  });
  it('normalizes and bounds the initial display name', async () => {
    const test = controlledProfiles({ profileDisplayNameMaxLength: 5 });
    expect(await test.ensure('owner', identity('  Éowyn\t Snow  '))).toMatchObject({
      displayName: 'Éowyn',
      handle: 'eowyn',
    });
  });
  it('avoids reserved initial handles before and after truncation', async () => {
    const test = controlledProfiles();
    for (const [display, handle] of [
      ['Admin', 'admin-profile'],
      ['Asset', 'asset-profile'],
      ['GraphQL', 'graphql-profile'],
      ['Tags', 'tags-profile'],
    ]) {
      expect((await test.ensure(display, identity(display))).handle).toBe(handle);
    }
    expect(
      (await test.ensure('long', identity('A very long profile display name'))).handle.length
    ).toBeLessThanOrEqual(20);
    test.setPolicy({ profileHandleMaxLength: 8 });
    const security = await test.ensure('security', identity('Security'));
    expect(security.handle).not.toBe('security');
    expect(security.handle.length).toBeLessThanOrEqual(8);
  });
  it.each([1, 2, 3])('keeps collision handles within a maximum of %i', async (maximum) => {
    const test = controlledProfiles({ profileHandleMaxLength: maximum });
    const first = await test.ensure('first');
    const second = await test.ensure('second');
    expect(second.handle).not.toBe(first.handle);
    expect(second.handle.length).toBeLessThanOrEqual(maximum);
    expect(second.handle).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });
  it('normalizes Unicode whitespace and rejects blank or over-limit names without a transition', async () => {
    const test = controlledProfiles();
    await test.ensure();
    const changed = accepted(
      await test.run((p) => p.updateDetails(principal, { displayName: '  Éowyn\t雪\nQueen  ' }, 1))
    );
    expect(changed).toMatchObject({ displayName: 'Éowyn 雪 Queen', version: 2 });
    test.setPolicy({ profileDisplayNameMaxLength: 3 });
    for (const displayName of [' \t\n ', '雪雪雪雪']) {
      expect(await test.run((p) => p.updateDetails(principal, { displayName }, 2))).toMatchObject({
        _tag: 'Rejected',
        reason: 'invalid-display-name',
      });
    }
    expect((await test.ensure()).displayName).toBe(changed.displayName);
    expect(test.transitions).toHaveLength(2);
  });
  it('clears Biography while preserving aliases and rejects stale no-ops', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();
    const changed = accepted(
      await test.run((p) => p.changeHandle(principal, 'biography-writer', original.version))
    );
    const edited = accepted(
      await test.run((p) =>
        p.updateDetails(principal, { biographyMarkdown: 'Original **Biography**' }, changed.version)
      )
    );
    expect(
      await test.run((p) =>
        p.updateDetails(principal, { biographyMarkdown: edited.biographyMarkdown }, edited.version)
      )
    ).toEqual({ _tag: 'Success', profile: edited });
    expect(
      await test.run((p) =>
        p.updateDetails(principal, { biographyMarkdown: edited.biographyMarkdown }, changed.version)
      )
    ).toMatchObject({ _tag: 'Rejected', reason: 'version-conflict' });
    const cleared = accepted(
      await test.run((p) => p.updateDetails(principal, { biographyMarkdown: '' }, edited.version))
    );
    expect(cleared).toMatchObject({
      biographyMarkdown: '',
      version: edited.version + 1,
      aliases: changed.aliases,
    });
    expect(
      accepted(
        await test.run((p) =>
          p.updateDetails(principal, { biographyMarkdown: '' }, cleared.version)
        )
      )
    ).toEqual(cleared);
    expect(test.transitions.filter((t) => t.mutation.type === 'details')).toHaveLength(2);
  });
  it.each([
    '<script>alert(1)</script>',
    '[![Picture](wallpaper:wlpr_owned)](https://example.com)',
    '[Unsafe](javascript:alert%281%29)',
    '[Credentials](https://user:pass@example.com)',
    '![Remote](https://example.com/image.png)',
    '[Custom](wallpaper:wlpr_owned)',
    '![Data](data:image/png;base64,eA==)',
  ])('rejects unsafe Biography without applying either field: %s', async (biographyMarkdown) => {
    const test = controlledProfiles();
    const original = await test.ensure();
    expect(
      await test.run((p) =>
        p.updateDetails(principal, { displayName: 'Rejected Name', biographyMarkdown }, 1)
      )
    ).toMatchObject({ _tag: 'Rejected', reason: 'invalid-biography' });
    expect(await test.ensure()).toEqual(original);
    expect(test.transitions).toHaveLength(1);
  });
  it('distinguishes unavailable and foreign Wallpaper embeds before accepting owned publication', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();
    const draft = {
      displayName: 'Updated Name',
      biographyMarkdown: '![Owned](wallpaper:wlpr_owned)',
    };
    expect(await test.run((p) => p.updateDetails(principal, draft, 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'unavailable-biography-wallpaper',
      retryable: true,
    });
    test.publishWallpaper('wlpr_owned', 'other');
    expect(await test.run((p) => p.updateDetails(principal, draft, 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'unavailable-biography-wallpaper',
      retryable: false,
    });
    expect(await test.ensure()).toEqual(original);
    test.publishWallpaper('wlpr_mine', 'owner');
    const authored = '![Mine](wallpaper:wlpr_mine)\n\n**My work**';
    expect(
      accepted(
        await test.run((p) => p.updateDetails(principal, { biographyMarkdown: authored }, 1))
      )
    ).toMatchObject({ biographyMarkdown: authored, version: 2 });
    expect(test.transitions).toHaveLength(2);
  });
  it('counts Biography Unicode code points without truncating authored text', async () => {
    const test = controlledProfiles({ profileBiographyMaxLength: 4 });
    expect((await test.ensure()).biographyMaxLength).toBe(4);
    const changed = accepted(
      await test.run((p) => p.updateDetails(principal, { biographyMarkdown: '👋abc' }, 1))
    );
    expect(changed.biographyMarkdown).toBe('👋abc');
    expect(
      await test.run((p) => p.updateDetails(principal, { biographyMarkdown: '👋abcd' }, 2))
    ).toMatchObject({ _tag: 'Rejected', reason: 'invalid-biography' });
    expect(await test.ensure()).toEqual(changed);
    expect(test.transitions).toHaveLength(2);
  });
  it('rejects reserved and out-of-range normalized Handles', async () => {
    const test = controlledProfiles({ profileHandleMinLength: 3, profileHandleMaxLength: 10 });
    const before = await test.ensure();
    for (const handle of [
      ' ADMÍN ',
      'sUpPoRt',
      'GraphQL',
      'Asset',
      'settings',
      '--!!!',
      ' A ',
      'abcdefghijkl',
    ]) {
      expect(await test.run((p) => p.changeHandle(principal, handle, 1)), handle).toMatchObject({
        _tag: 'Rejected',
        reason: 'invalid-handle',
      });
    }
    expect(await test.ensure()).toEqual(before);
    expect(test.transitions).toHaveLength(1);
  });
  it('allows the exact seven-day cooldown boundary and normalized no-ops during cooldown', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    const first = accepted(await test.run((p) => p.changeHandle(principal, 'first-handle', 1)));
    expect(
      accepted(await test.run((p) => p.changeHandle(principal, ' FIRST__HANDLE ', 2)))
    ).toEqual(first);
    expect(await test.run((p) => p.changeHandle(principal, 'first-handle', 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'version-conflict',
    });
    at('2030-01-08T11:59:59.999Z');
    expect(await test.run((p) => p.changeHandle(principal, 'second-handle', 2))).toMatchObject({
      _tag: 'Rejected',
      reason: 'handle-cooldown',
      nextHandleChangeAt: new Date('2030-01-08T12:00:00.000Z'),
    });
    expect(await test.ensure()).toEqual(first);
    at('2030-01-08T12:00:00.000Z');
    const next = accepted(await test.run((p) => p.changeHandle(principal, 'second-handle', 2)));
    expect(next).toMatchObject({
      handle: 'second-handle',
      version: 3,
      lastHandleChangedAt: new Date('2030-01-08T12:00:00.000Z'),
    });
    expect(next.aliases).toHaveLength(2);
    expect(test.transitions).toHaveLength(3);
  });

  it('returns retained dates and preserves a scheduled expiry on retries until release', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const before = await test.ensure();
    await test.ensure('other');
    expect(before).toMatchObject({ retainedAliasLimit: 3, aliases: [] });
    const changed = accepted(await test.run((p) => p.changeHandle(principal, 'new-handle', 1)));
    expect(changed.aliases).toEqual([
      {
        handle: before.handle,
        claimGeneration: expect.any(Number),
        createdAt: '2030-01-01T12:00:00.000Z',
        expiresAt: null,
      },
    ]);
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, before.handle.toUpperCase(), 2))
    );
    expect(scheduled).toMatchObject({
      version: 3,
      lastHandleChangedAt: changed.lastHandleChangedAt,
      aliases: [{ ...changed.aliases[0], expiresAt: '2030-01-02T12:00:00.000Z' }],
    });
    at('2030-01-02T12:00:00.001Z');
    expect(
      accepted(await test.run((p) => p.scheduleAliasExpiry(principal, before.handle, 3)))
    ).toEqual(scheduled);
    expect(await test.run((p) => p.scheduleAliasExpiry(principal, before.handle, 2))).toMatchObject(
      { _tag: 'Rejected', reason: 'version-conflict' }
    );
    expect(
      await test.run((p) => p.changeHandle({ profileId: 'other' }, before.handle, 1))
    ).toMatchObject({ _tag: 'Rejected', reason: 'handle-unavailable' });
    const renamed = accepted(
      await test.run((p) => p.updateDetails(principal, { displayName: 'New name' }, 3))
    );
    expect(renamed).toMatchObject({ aliases: scheduled.aliases, retainedAliasLimit: 3 });
    expect(test.transitions.filter((t) => t.mutation.type === 'schedule')).toHaveLength(1);
  });
  it('allows only an owner to schedule or immediately expire an existing alias at the last-seen version', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();
    await test.ensure('other');
    const changed = accepted(await test.run((p) => p.changeHandle(principal, 'current-handle', 1)));
    for (const command of [
      () => test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 1)),
      () => test.run((p) => p.expireAliasImmediately(principal, original.handle, 1)),
      () => test.run((p) => p.reactivateAlias(principal, original.handle, 1)),
    ])
      expect(await command()).toMatchObject({ _tag: 'Rejected', reason: 'version-conflict' });
    for (const handle of [changed.handle, 'unclaimed-alias']) {
      expect(await test.run((p) => p.scheduleAliasExpiry(principal, handle, 2))).toMatchObject({
        _tag: 'Rejected',
        reason: 'alias-not-found',
      });
      expect(await test.run((p) => p.expireAliasImmediately(principal, handle, 2))).toMatchObject({
        _tag: 'Rejected',
        reason: 'alias-not-found',
      });
    }
    expect(
      await test.run((p) => p.scheduleAliasExpiry({ profileId: 'other' }, original.handle, 1))
    ).toMatchObject({ _tag: 'Rejected', reason: 'alias-not-found' });
    expect(
      await test.run((p) => p.expireAliasImmediately(principal, original.handle, 2))
    ).toMatchObject({ _tag: 'Rejected', reason: 'alias-not-scheduled' });
    expect(await test.ensure()).toEqual(changed);
    expect(test.transitions).toHaveLength(3);
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2))
    );
    expect(
      await test.run((p) => p.expireAliasImmediately({ profileId: 'other' }, original.handle, 1))
    ).toMatchObject({ _tag: 'Rejected', reason: 'alias-not-found' });
    const expired = accepted(
      await test.run((p) => p.expireAliasImmediately(principal, original.handle, scheduled.version))
    );
    expect(expired).toMatchObject({
      handle: changed.handle,
      aliases: [],
      version: 4,
      lastHandleChangedAt: changed.lastHandleChangedAt,
    });
    expect(
      await test.run((p) => p.expireAliasImmediately(principal, original.handle, 4))
    ).toMatchObject({ _tag: 'Rejected', reason: 'alias-not-found' });
  });
  it.each([0, 1])(
    'rejects scheduled and released reactivation with no slot at limit %i',
    async (limit) => {
      at('2030-01-01T00:00:00.000Z');
      const test = controlledProfiles();
      const original = await test.ensure();
      const changed = accepted(
        await test.run((p) => p.changeHandle(principal, 'second-handle', 1))
      );
      const scheduled = accepted(
        await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, changed.version))
      );
      at('2030-01-08T00:00:00.000Z');
      if (limit === 1)
        accepted(
          await test.run((p) => p.changeHandle(principal, 'current-handle', scheduled.version))
        );
      test.setPolicy({ profileRetainedAliasLimit: limit });
      const before = await test.ensure();
      expect(before.historicalHandles).toContainEqual({
        handle: original.handle,
        eligibleUntil: '2030-01-31T00:00:00.000Z',
        unavailableReason: 'alias-limit',
      });
      expect(
        await test.run((p) => p.reactivateAlias(principal, original.handle, before.version))
      ).toMatchObject({ _tag: 'Rejected', reason: 'alias-limit' });
      expect(await test.ensure()).toEqual(before);
      const released = accepted(
        await test.run((p) => p.expireAliasImmediately(principal, original.handle, before.version))
      );
      expect(
        await test.run((p) => p.reactivateAlias(principal, original.handle, released.version))
      ).toMatchObject({ _tag: 'Rejected', reason: 'alias-limit' });
      expect(await test.ensure()).toEqual(released);
      expect(released.aliases).toEqual(
        before.aliases.filter((alias) => alias.handle !== original.handle)
      );
      expect(test.transitions.filter((t) => t.mutation.type === 'reactivate')).toHaveLength(0);
    }
  );
  it('reports another owner claim as unavailable and rejects reactivation', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'current-handle', 1));
    await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2));
    const released = accepted(
      await test.run((p) => p.expireAliasImmediately(principal, original.handle, 3))
    );
    await test.ensure('other');
    accepted(await test.run((p) => p.changeHandle({ profileId: 'other' }, original.handle, 1)));
    const before = await test.ensure();
    expect(before.historicalHandles).toEqual([
      { ...released.historicalHandles[0], unavailableReason: 'claimed' },
    ]);
    expect(
      await test.run((p) => p.reactivateAlias(principal, original.handle, released.version))
    ).toMatchObject({ _tag: 'Rejected', reason: 'handle-unavailable' });
    expect(await test.ensure()).toEqual(before);
    expect(test.transitions.filter((t) => t.mutation.type === 'reactivate')).toHaveLength(0);
  });
  it('excludes expiring aliases from the retained limit immediately', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles({ profileRetainedAliasLimit: 1 });
    const before = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'first', 1));
    at('2030-01-08T12:00:00.000Z');
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, before.handle, 2))
    );
    const updated = accepted(await test.run((p) => p.changeHandle(principal, 'second', 3)));
    expect(updated.aliases).toEqual([
      scheduled.aliases[0],
      {
        handle: 'first',
        claimGeneration: expect.any(Number),
        createdAt: '2030-01-08T12:00:00.000Z',
        expiresAt: null,
      },
    ]);
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'handle',
      handle: 'second',
      scheduledAliases: [],
    });
  });
  it('schedules all excess aliases in one version when the retained limit becomes zero', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const before = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'first', 1));
    test.setPolicy({ profileRetainedAliasLimit: 0 });
    at('2030-01-08T12:00:00.000Z');
    const updated = accepted(await test.run((p) => p.changeHandle(principal, 'second', 2)));
    expect(updated).toMatchObject({ version: 3, retainedAliasLimit: 0 });
    expect(
      updated.aliases.map((alias) => ({ handle: alias.handle, expiresAt: alias.expiresAt }))
    ).toEqual([
      { handle: before.handle, expiresAt: '2030-01-09T12:00:00.000Z' },
      { handle: 'first', expiresAt: '2030-01-09T12:00:00.000Z' },
    ]);
    expect(test.transitions).toHaveLength(3);
  });
  it('retains a kept claim, releases it immediately, and creates a new generation on reactivation', async () => {
    const test = controlledProfiles();
    const before = await test.ensure();
    const changed = accepted(await test.run((p) => p.changeHandle(principal, 'second', 1)));
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, before.handle, 2))
    );
    if (!scheduled.aliases[0].expiresAt) throw new Error('Expected scheduled alias');
    const scheduledDeadline = new Date(scheduled.aliases[0].expiresAt);
    const kept = accepted(await test.run((p) => p.reactivateAlias(principal, before.handle, 3)));
    expect(kept.aliases[0]).toMatchObject({
      claimGeneration: changed.aliases[0]?.claimGeneration,
      expiresAt: null,
    });
    expect(
      await test.run((p) =>
        p.expireDueAlias(
          {
            profileId: 'owner',
            handle: before.handle,
            claimGeneration: scheduled.aliases[0].claimGeneration,
          },
          scheduledDeadline
        )
      )
    ).toBe(false);
    expect(accepted(await test.run((p) => p.reactivateAlias(principal, before.handle, 4)))).toEqual(
      kept
    );
    await test.run((p) => p.scheduleAliasExpiry(principal, before.handle, 4));
    await test.run((p) => p.expireAliasImmediately(principal, before.handle, 5));
    const reactivated = accepted(
      await test.run((p) => p.reactivateAlias(principal, before.handle, 6))
    );
    expect(reactivated).toMatchObject({ version: 7, handle: 'second' });
    expect(reactivated.aliases[0].claimGeneration).toBeGreaterThan(
      changed.aliases[0].claimGeneration
    );
  });

  it('adopts a staged picture just before expiry and rejects exactly expired pictures without a transition', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    const expiresAt = new Date('2030-01-01T13:00:00.000Z');
    test.stagePicture({ id: 'before-deadline', profileId: 'owner', expiresAt });
    test.stagePicture({ id: 'at-deadline', profileId: 'owner', expiresAt });
    at('2030-01-01T12:59:59.999Z');
    const adopted = accepted(
      await test.run((p) => p.adoptPicture(principal, 'before-deadline', 1))
    );
    expect(adopted).toMatchObject({ pictureAssetId: 'before-deadline', version: 2 });
    at(expiresAt.toISOString());
    expect(await test.run((p) => p.adoptPicture(principal, 'at-deadline', 2))).toMatchObject({
      _tag: 'Rejected',
      reason: 'picture-unavailable',
    });
    expect(await test.ensure()).toEqual(adopted);
    expect(test.transitions.filter((t) => t.mutation.type === 'picture')).toHaveLength(1);
  });
  it.each([
    'admin',
    'api',
    'asset',
    'color-extractor',
    'docs',
    'documentation',
    'gateway',
    'graphql',
    'health',
    'help',
    'ingestor',
    'login',
    'openapi',
    'profile',
    'profiles',
    'ready',
    'security',
    'settings',
    'sign-in',
    'sign-up',
    'sso-callback',
    'support',
    'tags',
    'upload',
    'user',
    'variant-generator',
    'wallpapers',
  ])('refuses the reserved name %s as a Handle', async (handle) => {
    const test = controlledProfiles();
    await test.ensure();

    expect(await test.run((p) => p.changeHandle(principal, handle, 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'invalid-handle',
    });
    expect(test.transitions.map((entry) => entry.mutation.type)).toEqual(['created']);
  });
  it.each([
    ['minimum', 'abc'],
    ['maximum', 'abcdefghij'],
  ])('accepts a Handle of exactly the %s length', async (_, handle) => {
    const test = controlledProfiles({ profileHandleMinLength: 3, profileHandleMaxLength: 10 });
    await test.ensure();

    expect(accepted(await test.run((p) => p.changeHandle(principal, handle, 1))).handle).toBe(
      handle
    );
  });
  it('takes back a retained alias as the Handle without scheduling it for expiry', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles({ profileRetainedAliasLimit: 1 });
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'grace', 1));
    at('2030-01-08T12:00:00.000Z');

    const restored = accepted(await test.run((p) => p.changeHandle(principal, original.handle, 2)));

    expect(restored).toMatchObject({ handle: original.handle, version: 3 });
    expect(restored.aliases).toEqual([
      {
        handle: 'grace',
        claimGeneration: expect.any(Number),
        createdAt: '2030-01-08T12:00:00.000Z',
        expiresAt: null,
      },
    ]);
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'handle',
      handle: original.handle,
      scheduledAliases: [],
    });
  });
  it('accepts a display name of exactly the maximum length', async () => {
    const test = controlledProfiles({ profileDisplayNameMaxLength: 4 });
    await test.ensure();

    expect(
      accepted(await test.run((p) => p.updateDetails(principal, { displayName: '雪雪雪雪' }, 1)))
    ).toMatchObject({ displayName: '雪雪雪雪', version: 2 });
  });
  it('drops the space left when the bound cuts an initial display name between words', async () => {
    const test = controlledProfiles({ profileDisplayNameMaxLength: 4 });

    expect((await test.ensure('owner', identity('Ada Lovelace'))).displayName).toBe('Ada');
  });
  it('generates a Handle for a display name without Latin letters or digits', async () => {
    const test = controlledProfiles();

    const created = await test.ensure('owner', identity('雪'));

    expect(created.displayName).toBe('雪');
    expect(created.handle).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(created.handle.length).toBeLessThanOrEqual(20);
  });
  it('describes the picture upload limits of the policy to the owner', async () => {
    const test = controlledProfiles({
      profilePictureMaxBytes: 1000,
      profilePictureMaxPixels: 2000,
      profilePictureMaxDecodedBytes: 3000,
    });

    expect((await test.ensure()).pictureUploadLimits).toEqual({
      maxBytes: 1000,
      maxPixels: 2000,
      maxDecodedBytes: 3000,
    });
  });
  it.each<[string, Command]>([
    ['ensure', (p) => p.ensure(anonymous)],
    ['updateDetails', (p) => p.updateDetails(anonymous, { displayName: 'Mallory' }, 1)],
    ['changeHandle', (p) => p.changeHandle(anonymous, 'mallory', 1)],
    ['reactivateAlias', (p) => p.reactivateAlias(anonymous, 'ada', 1)],
    ['scheduleAliasExpiry', (p) => p.scheduleAliasExpiry(anonymous, 'ada', 1)],
    ['expireAliasImmediately', (p) => p.expireAliasImmediately(anonymous, 'ada', 1)],
  ])(
    'rejects %s from an unauthenticated principal without creating or changing a Profile',
    async (_, command) => {
      const test = controlledProfiles();
      await test.ensure();

      expect(await test.run(command)).toMatchObject({ _tag: 'Rejected', reason: 'unauthorized' });
      expect(test.identityReads).toEqual(['owner']);
      expect(test.creations).toHaveLength(1);
      expect(test.transitions).toHaveLength(1);
    }
  );
  it('rejects reactivating the current Handle', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();

    expect(await test.run((p) => p.reactivateAlias(principal, original.handle, 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'invalid-alias-command',
    });
    expect(test.transitions).toHaveLength(1);
  });
  it('rejects reactivating a Handle the owner never held', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();

    expect(await test.run((p) => p.reactivateAlias(principal, 'never-held', 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'ineligible-handle',
    });
    expect(await test.ensure()).toEqual(original);
    expect(test.transitions).toHaveLength(1);
  });
  it('reactivates a released Handle while the only other alias is already scheduled to expire', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles({ profileRetainedAliasLimit: 1 });
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'first', 1));
    await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2));
    await test.run((p) => p.expireAliasImmediately(principal, original.handle, 3));
    at('2030-01-08T12:00:00.000Z');
    const released = {
      handle: original.handle,
      eligibleUntil: '2030-01-31T12:00:00.000Z',
    };

    const full = accepted(await test.run((p) => p.changeHandle(principal, 'second', 4)));
    expect(full.historicalHandles).toEqual([{ ...released, unavailableReason: 'alias-limit' }]);
    const freed = accepted(await test.run((p) => p.scheduleAliasExpiry(principal, 'first', 5)));
    expect(freed.historicalHandles).toContainEqual({ ...released, unavailableReason: null });
    const reactivated = accepted(
      await test.run((p) => p.reactivateAlias(principal, original.handle, 6))
    );

    expect(reactivated.aliases.map((alias) => [alias.handle, alias.expiresAt])).toEqual([
      [original.handle, null],
      ['first', '2030-01-09T12:00:00.000Z'],
    ]);
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'reactivate',
      handle: original.handle,
      before: null,
    });
  });
  it('records an immediate expiry with the claim it released and its scheduled deadline', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'current', 1));
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2))
    );

    await test.run((p) => p.expireAliasImmediately(principal, original.handle, 3));

    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'expire',
      handle: original.handle,
      claimGeneration: scheduled.aliases[0].claimGeneration,
      before: '2030-01-02T12:00:00.000Z',
      reason: 'immediate',
    });
  });
  it('expires a scheduled alias at its deadline, not before and not twice', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'current', 1));
    const scheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2))
    );
    const due = {
      profileId: 'owner',
      handle: original.handle,
      claimGeneration: scheduled.aliases[0].claimGeneration,
    };
    const deadline = new Date('2030-01-02T12:00:00.000Z');

    expect(await test.run((p) => p.expireDueAlias(due, new Date('2030-01-02T11:59:59.999Z')))).toBe(
      false
    );
    expect(await test.ensure()).toEqual(scheduled);
    expect(await test.run((p) => p.expireDueAlias(due, deadline))).toBe(true);
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'expire',
      handle: original.handle,
      claimGeneration: due.claimGeneration,
      before: '2030-01-02T12:00:00.000Z',
      reason: 'scheduled',
    });
    expect(await test.ensure()).toMatchObject({ aliases: [], version: 4 });
    expect(await test.run((p) => p.expireDueAlias(due, deadline))).toBe(false);
    expect(test.transitions.filter((t) => t.mutation.type === 'expire')).toHaveLength(1);
  });
  it('keeps a reactivated alias when the expiry of its earlier claim falls due', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const original = await test.ensure();
    await test.run((p) => p.changeHandle(principal, 'current', 1));
    const earlier = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 2))
    );
    await test.run((p) => p.expireAliasImmediately(principal, original.handle, 3));
    await test.run((p) => p.reactivateAlias(principal, original.handle, 4));
    const rescheduled = accepted(
      await test.run((p) => p.scheduleAliasExpiry(principal, original.handle, 5))
    );

    expect(
      await test.run((p) =>
        p.expireDueAlias(
          {
            profileId: 'owner',
            handle: original.handle,
            claimGeneration: earlier.aliases[0].claimGeneration,
          },
          new Date('2030-01-03T12:00:00.000Z')
        )
      )
    ).toBe(false);
    expect(await test.ensure()).toEqual(rescheduled);
  });
  it('starts a picture import when the identity has a picture', async () => {
    const test = controlledProfiles();

    expect((await test.ensure('owner', pictured)).pictureImportStatus).toBe('pending');
    expect(test.creations).toEqual([expect.objectContaining({ imageUrl: pictured.imageUrl })]);
  });
  it('adopts an imported picture for the current import lease only', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    const created = await test.ensure('owner', pictured);
    const expiresAt = new Date('2030-01-31T12:00:00.000Z');
    test.stagePicture({ id: 'superseded-download', profileId: 'owner', expiresAt });
    test.stagePicture({ id: 'current-download', profileId: 'owner', expiresAt });
    test.claimImport('owner', 'superseded-lease');
    test.claimImport('owner', 'current-lease');

    expect(
      await test.run((p) =>
        p.adoptImportedPicture(
          { profileId: 'owner', leaseToken: 'superseded-lease' },
          'superseded-download'
        )
      )
    ).toEqual({ _tag: 'Success', profile: created });
    expect(test.transitions.map((entry) => entry.mutation.type)).toEqual(['created']);
    expect(
      await test.run((p) =>
        p.adoptImportedPicture(
          { profileId: 'owner', leaseToken: 'current-lease' },
          'current-download'
        )
      )
    ).toMatchObject({
      _tag: 'Success',
      profile: { pictureAssetId: 'current-download', pictureImportStatus: 'complete', version: 2 },
    });
    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'picture',
      asset: { id: 'current-download', profileId: 'owner', state: 'staged', expiresAt },
      source: 'clerk-import',
    });
  });
  it('settles a pending picture import when the owner removes the picture first', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure('owner', pictured);

    const removed = accepted(await test.run((p) => p.adoptPicture(principal, null, 1)));

    expect(removed).toMatchObject({
      pictureAssetId: null,
      pictureImportStatus: 'complete',
      version: 2,
    });
    expect(accepted(await test.run((p) => p.adoptPicture(principal, null, 2)))).toEqual(removed);
    expect(test.transitions.map((entry) => entry.mutation)).toEqual([
      expect.objectContaining({ type: 'created' }),
      { type: 'picture', asset: null, source: 'remove' },
    ]);
  });
  it('records an adopted staged picture as an owner upload', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    const expiresAt = new Date('2030-01-31T12:00:00.000Z');
    test.stagePicture({ id: 'portrait', profileId: 'owner', expiresAt });

    await test.run((p) => p.adoptPicture(principal, 'portrait', 1));

    expect(test.transitions.at(-1)?.mutation).toEqual({
      type: 'picture',
      asset: { id: 'portrait', profileId: 'owner', state: 'staged', expiresAt },
      source: 'upload',
    });
  });
  it('keeps a repeated adoption of the current picture unchanged while a new attachment is pending', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    test.stagePicture({
      id: 'portrait',
      profileId: 'owner',
      expiresAt: new Date('2030-01-31T12:00:00.000Z'),
    });
    const adopted = accepted(await test.run((p) => p.adoptPicture(principal, 'portrait', 1)));
    test.beginAttachment('owner');

    expect(await test.run((p) => p.adoptPicture(principal, 'portrait', 2))).toEqual({
      _tag: 'Success',
      profile: adopted,
    });
    expect(test.transitions.filter((t) => t.mutation.type === 'picture')).toHaveLength(1);
  });
  it('rejects a picture that was never staged', async () => {
    const test = controlledProfiles();
    const original = await test.ensure();

    expect(await test.run((p) => p.adoptPicture(principal, 'never-staged', 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'picture-unavailable',
    });
    expect(await test.ensure()).toEqual(original);
  });
  it('rejects a picture staged for another Profile and leaves it for its owner', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    await test.ensure('other');
    test.stagePicture({
      id: 'theirs',
      profileId: 'other',
      expiresAt: new Date('2030-01-31T12:00:00.000Z'),
    });

    expect(await test.run((p) => p.adoptPicture(principal, 'theirs', 1))).toMatchObject({
      _tag: 'Rejected',
      reason: 'picture-unavailable',
    });
    expect(
      accepted(await test.run((p) => p.adoptPicture({ profileId: 'other' }, 'theirs', 1)))
    ).toMatchObject({ id: 'other', pictureAssetId: 'theirs', version: 2 });
  });
  it('rejects a picture the owner has already replaced', async () => {
    at('2030-01-01T12:00:00.000Z');
    const test = controlledProfiles();
    await test.ensure();
    const expiresAt = new Date('2030-01-31T12:00:00.000Z');
    test.stagePicture({ id: 'replaced', profileId: 'owner', expiresAt });
    test.stagePicture({ id: 'replacement', profileId: 'owner', expiresAt });
    await test.run((p) => p.adoptPicture(principal, 'replaced', 1));
    const current = accepted(await test.run((p) => p.adoptPicture(principal, 'replacement', 2)));

    expect(await test.run((p) => p.adoptPicture(principal, 'replaced', 3))).toMatchObject({
      _tag: 'Rejected',
      reason: 'picture-unavailable',
    });
    expect(await test.ensure()).toEqual(current);
  });
});
