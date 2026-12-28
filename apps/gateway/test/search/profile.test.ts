import { it as effectIt } from '@effect/vitest';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Profile } from '../../src/capabilities/catalogue/index.js';
import { defaultOutputLimits } from '../dsl/domain/assets.js';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { buildProfilePublished } from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

const profile = (name: string, overrides: Partial<Profile> = {}) =>
  buildProfile(name, name, { displayName: name, ...overrides });

describe('OpenSearch profile projection port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const publish = (scope: AliasedOpenSearchDsl, snapshot: Profile) =>
    scope.record(buildProfilePublished(snapshot, { occurredAt: snapshot.updatedAt }));

  it('stores and reads the gateway-owned profile snapshot', async () => {
    const scope = store.scoped();
    const snapshot = profile('reader', {
      displayName: 'Reader',
      biographyMarkdown: 'A biography',
      pictureAssetId: 'picture-1',
    });
    scope.expectCompleted(await publish(scope, snapshot));
    await scope.expectProfileVisible(snapshot.id, snapshot, { exact: true });
    await scope.expectHandleResolvesTo('READER', snapshot);
    await scope.expectHandleUnknown('read');
  });

  it.each(['without-aliases', 'without-lifetimes'] as const)(
    'upgrades an existing Profile index %s without losing stored Profiles',
    async (legacy) => {
      const scope = store.scoped();
      const existing = createSearchFixture();
      await existing.connect();
      const snapshot = profile('legacy');
      let upgraded: Awaited<ReturnType<typeof acquireSearchFixture>> | undefined;
      try {
        await store.createLegacyProfileIndex(existing.index('profiles'), legacy);
        await store.indexDocument(existing.index('profiles'), scope.aliases.profile(snapshot.id), {
          ...snapshot,
          id: scope.aliases.profile(snapshot.id),
          handle: scope.aliases.handle(snapshot.handle),
        });
        upgraded = await acquireSearchFixture(existing.options);
        expect(await Effect.runPromise(scope.through(upgraded).read.profile(snapshot.id))).toEqual(
          snapshot
        );
        const withAlias = {
          ...snapshot,
          version: 2,
          aliases: [
            {
              handle: 'legacy-alias',
              claimGeneration: 1,
              createdAt: DEFAULT_TIMESTAMP,
              expiresAt: null,
            },
          ],
        };
        await Effect.runPromise(
          scope.through(upgraded).project.record(buildProfilePublished(withAlias))
        );
        expect(
          await Effect.runPromise(
            scope.through(upgraded).read.profileByHandle(withAlias.aliases[0].handle)
          )
        ).toEqual(withAlias);
        const mapping = await store.getIndexMapping(existing.index('profiles'));
        expect(mapping.properties.aliases).toMatchObject({
          type: 'nested',
          properties: { createdAt: { type: 'date' }, expiresAt: { type: 'date' } },
        });
      } finally {
        await upgraded?.dispose();
        await existing.destroy();
      }
    }
  );

  it('updates the complete profile snapshot when its version advances', async () => {
    const scope = store.scoped();
    const original = profile('artist');
    await publish(scope, original);
    const current = {
      ...original,
      displayName: 'Current',
      handle: 'current',
      biographyMarkdown: 'Updated biography',
      pictureAssetId: 'picture-2',
      version: 2,
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    await publish(scope, current);
    await scope.expectProfileVisible(original.id, current, { exact: true });
    await scope.expectHandleUnknown(original.handle);
    await scope.expectHandleResolvesTo(current.handle, current);
  });

  it('retains alias snapshots and their lifetime metadata across every read boundary', async () => {
    const scope = store.scoped();
    const snapshot = profile('owner', {
      handle: 'current',
      claimGeneration: 4,
      aliases: [
        { handle: 'retained', claimGeneration: 1 },
        {
          handle: 'lifetime',
          claimGeneration: 2,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt: null,
        },
        {
          handle: 'scheduled',
          claimGeneration: 3,
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    });
    await publish(scope, snapshot);
    await scope.expectProfileVisible(snapshot.id, snapshot, { exact: true });
    await scope.expectHandleResolvesTo('LIFETIME', snapshot);
    expect(await scope.readProfiles([snapshot.id])).toEqual([snapshot]);
  });

  it('compares the requested claim generation rather than unrelated Handles or aliases', async () => {
    const scope = store.scoped();
    const stale = profile('stale', {
      handle: 'unrelated',
      claimGeneration: 100,
      aliases: [
        { handle: 'reclaimed-current', claimGeneration: 10 },
        { handle: 'reclaimed-former', claimGeneration: 20 },
        { handle: 'unrelated-alias', claimGeneration: 99 },
      ],
    });
    const current = profile('current-winner', {
      handle: 'reclaimed-current',
      claimGeneration: 11,
    });
    const alias = profile('alias-winner', {
      handle: 'new-owner',
      claimGeneration: 40,
      aliases: [{ handle: 'reclaimed-former', claimGeneration: 21 }],
    });
    await publish(scope, stale);
    await publish(scope, current);
    await publish(scope, alias);
    await scope.expectHandleResolvesTo('reclaimed-current', current);
    await scope.expectHandleResolvesTo('reclaimed-former', alias);
  });

  effectIt.effect('stops resolving only the expired matching alias at its exact deadline', () =>
    Effect.gen(function* () {
      const scope = store.scoped();
      const expiresAt = '2030-01-02T12:00:00.000Z';
      const aliasHandle = 'expiring';
      const legacyHandle = 'legacy';
      const retainedHandle = 'retained';
      const snapshot = profile('owner', {
        aliases: [
          { handle: aliasHandle, claimGeneration: 1, expiresAt },
          { handle: legacyHandle, claimGeneration: 2 },
          { handle: retainedHandle, claimGeneration: 3, expiresAt: null },
        ],
      });
      yield* Effect.promise(() => publish(scope, snapshot));
      const deadline = DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt));
      yield* TestClock.setTime(deadline - 1);
      expect(yield* scope.read.profileByHandle(aliasHandle)).toEqual(snapshot);
      yield* TestClock.setTime(deadline);
      expect(yield* scope.read.profileByHandle(aliasHandle)).toBeNull();
      expect(yield* scope.read.profileByHandle(legacyHandle)).toEqual(snapshot);
      expect(yield* scope.read.profileByHandle(retainedHandle)).toEqual(snapshot);
      expect(yield* scope.read.profileByHandle(snapshot.handle)).toEqual(snapshot);
    })
  );

  it('preserves authored Biography and picture removal when older snapshots replay', async () => {
    const scope = store.scoped();
    const authored =
      '## My work\n\n**Night skies** 🌌\n\n`<em>literal code</em>`\n\n![Aurora](wallpaper:wallpaper-1)';
    const initial = profile('author', {
      biographyMarkdown: authored,
      pictureAssetId: 'imported',
    });
    await publish(scope, initial);
    expect((await scope.readProfile(initial.id))?.biographyMarkdown).toBe(authored);
    const replaced = { ...initial, pictureAssetId: 'uploaded', version: 2 };
    await publish(scope, replaced);
    const removed = { ...replaced, biographyMarkdown: '', pictureAssetId: null, version: 3 };
    await publish(scope, removed);
    scope.expectIgnored(await publish(scope, replaced));
    scope.expectIgnored(await publish(scope, initial));
    await scope.expectProfileVisible(initial.id, removed, { exact: true });
  });

  effectIt.effect(
    'cancels alias expiry and restores released claims without stale replay undoing either',
    () =>
      Effect.gen(function* () {
        const scope = store.scoped();
        const expiresAt = '2030-01-02T12:00:00.000Z';
        const aliasHandle = 'reactivated';
        const scheduledAlias = {
          handle: aliasHandle,
          claimGeneration: 1,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt,
        };
        const scheduled = profile('owner', {
          aliases: [scheduledAlias],
          version: 2,
        });
        yield* Effect.promise(() => publish(scope, scheduled));
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)));
        expect(yield* scope.read.profileByHandle(aliasHandle)).toBeNull();

        const reactivated = {
          ...scheduled,
          version: 3,
          aliases: [{ ...scheduledAlias, expiresAt: null }],
        };
        yield* Effect.promise(() => publish(scope, reactivated));
        expect(yield* scope.read.profileByHandle(aliasHandle)).toEqual(reactivated);

        const released = { ...reactivated, version: 4, aliases: [] };
        yield* Effect.promise(() => publish(scope, released));
        expect(yield* scope.read.profileByHandle(aliasHandle)).toBeNull();

        const restored = {
          ...reactivated,
          version: 5,
          aliases: [{ ...reactivated.aliases[0], claimGeneration: 6 }],
        };
        yield* Effect.promise(() => publish(scope, restored));
        scope.expectIgnored(yield* Effect.promise(() => publish(scope, released)));
        scope.expectIgnored(yield* Effect.promise(() => publish(scope, scheduled)));
        expect(yield* scope.read.profileByHandle(aliasHandle)).toEqual(restored);
      })
  );

  it('ignores stale and duplicate profile versions atomically', async () => {
    const scope = store.scoped();
    const current = profile('versioned', { version: 3, displayName: 'Current' });
    await publish(scope, current);
    scope.expectIgnored(await publish(scope, { ...current, version: 2, displayName: 'Stale' }));
    scope.expectIgnored(await publish(scope, { ...current, displayName: 'Duplicate overwrite' }));
    await scope.expectProfileVisible(current.id, current, { exact: true });
  });

  it('converges on the greatest profile version during concurrent writes', async () => {
    const scope = store.scoped();
    const original = profile('concurrent');
    await Promise.all([
      publish(scope, original),
      publish(scope, { ...original, version: 3 }),
      publish(scope, { ...original, version: 2 }),
    ]);
    await scope.expectProfileVisible(original.id, { version: 3 });
  });

  it('accepts an updated profile before its created event', async () => {
    const scope = store.scoped();
    const latest = profile('out-of-order', { version: 2 });
    await publish(scope, latest);
    await publish(scope, { ...latest, version: 1 });
    await scope.expectProfileVisible(latest.id, latest, { exact: true });
  });

  it('chooses the latest handle claim when snapshots temporarily share a handle', async () => {
    const scope = store.scoped();
    const sharedHandle = 'reclaimed';
    const original = profile('original', { handle: sharedHandle, claimGeneration: 1 });
    const current = profile('current', { handle: sharedHandle, claimGeneration: 2 });
    await publish(scope, current);
    await publish(scope, original);
    await scope.expectHandleResolvesTo(sharedHandle, current);
  });

  it('returns null for missing IDs and handles', async () => {
    const scope = store.scoped();
    await scope.expectProfileAbsent('missing');
    await scope.expectHandleUnknown('missing');
  });

  it('preserves duplicate IDs, input order and missing slots in batch reads', async () => {
    const scope = store.scoped();
    const first = profile('first');
    const second = profile('second');
    await publish(scope, first);
    await publish(scope, second);
    expect(await scope.readProfiles([second.id, first.id, 'missing', second.id])).toEqual([
      second,
      first,
      null,
      second,
    ]);
    expect(await scope.readProfiles([])).toEqual([]);
  });

  it('rejects malformed stored profiles at each read boundary', async () => {
    const scope = store.scoped();
    const id = scope.aliases.profile('malformed');
    await store.indexDocument(store.options.profileIndex, id, {
      id,
      handle: scope.aliases.handle('malformed'),
      claimGeneration: 1,
    });
    await scope.expectCatalogueUnavailable(scope.read.profile('malformed'));
    await scope.expectCatalogueUnavailable(scope.read.profileByHandle('malformed'));
    await scope.expectCatalogueUnavailable(scope.read.profiles(['malformed']));
  });

  it('attaches compact qualified HDR facts from asset.capabilities across all Profile reads', async () => {
    const scope = store.scoped();
    const announce = (
      assetId: string,
      revision: string,
      opts:
        | { terminal: true }
        | { terminal?: false; gamut: 'p3' | 'rec2020' | null; motion?: 'static' | 'animated' }
    ) =>
      scope.record({
        _tag: 'AssetCapabilitiesAnnounced',
        occurrence: {
          source: 'https://wallpaperdb/asset',
          id: `${assetId}-${revision}`,
          occurredAt: DEFAULT_TIMESTAMP,
        },
        snapshot: opts.terminal
          ? {
              assetId,
              revision,
              terminal: true,
              nativeCoverage: [],
              limits: [],
              capabilities: [],
            }
          : {
              assetId,
              revision,
              terminal: false,
              nativeCoverage: [{ width: 512, height: 512 }],
              limits: [defaultOutputLimits],
              capabilities: [
                {
                  kind: 'qualified',
                  format: 'webp',
                  motion: 'static',
                  range: 'sdr',
                  gamut: 'srgb',
                  depth: { kind: 'single', bits: 8 },
                  alpha: 'opaque',
                  coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
                },
                ...(opts.gamut
                  ? [
                      {
                        kind: 'qualified' as const,
                        format: 'avif' as const,
                        motion: opts.motion ?? ('static' as const),
                        range: 'hdr' as const,
                        gamut: opts.gamut,
                        depth: { kind: 'single' as const, bits: 10 },
                        alpha: 'opaque' as const,
                        coverage: [{ nativeIndex: 0, limitsIndex: 0 }],
                      },
                    ]
                  : []),
              ],
            },
      });

    const beforeAsset = 'hdr-before';
    const afterAsset = 'hdr-after';
    // Capabilities announced before the Profile joins.
    await announce(beforeAsset, '1', { gamut: 'p3' });
    const first = profile('hdr-1', {
      displayName: 'HDR Alpha',
      handle: 'hdr-alpha',
      pictureAssetId: beforeAsset,
    });
    const second = profile('hdr-2', {
      displayName: 'HDR Beta',
      handle: 'hdr-beta',
      pictureAssetId: afterAsset,
    });
    await publish(scope, first);
    await publish(scope, second);
    // Capabilities announced after the Profile joins.
    await announce(afterAsset, '1', { gamut: 'rec2020' });

    expect(await scope.readProfile(first.id)).toEqual({
      ...first,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' },
    });
    expect(await scope.readProfileByHandle(second.handle)).toEqual({
      ...second,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
    });
    expect(await scope.readProfiles([first.id, second.id, first.id])).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
    ]);
    const searched = await scope.searchProfiles('hdr-', { size: 10 });
    expect(searched.entries.map((entry) => entry.profile)).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
    ]);

    // In-place replacement updates HDR gamut and clears HDR when replaced by SDR or deleted.
    await announce(beforeAsset, '2', { gamut: 'rec2020' });
    expect((await scope.readProfile(first.id))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'rec2020',
    });
    await announce(beforeAsset, '3', { gamut: null });
    expect((await scope.readProfile(first.id))?.pictureHdr).toBeUndefined();
    await announce(afterAsset, '2', { terminal: true });
    expect((await scope.readProfile(second.id))?.pictureHdr).toBeUndefined();
  });
});
