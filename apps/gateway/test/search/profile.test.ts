import { it as effectIt } from '@effect/vitest';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Profile } from '../../src/capabilities/catalogue/index.js';
import type { AliasScope } from '../dsl/domain/aliases.js';
import { defaultOutputLimits } from '../dsl/domain/assets.js';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { buildProfilePublished } from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

function profile(ids: AliasScope, name: string, overrides: Partial<Profile> = {}): Profile {
  const id = ids.profile(name);
  return buildProfile(id, ids.handle(name), { displayName: name, ...overrides });
}

describe('OpenSearch profile projection port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  const publish = (snapshot: Profile) =>
    store.record(buildProfilePublished(snapshot, { occurredAt: snapshot.updatedAt }));

  it('stores and reads the gateway-owned profile snapshot', async () => {
    const ids = store.aliases();
    const snapshot = profile(ids, 'reader', {
      displayName: 'Reader',
      biographyMarkdown: 'A biography',
      pictureAssetId: ids.asset('picture-1'),
    });
    store.expectCompleted(await publish(snapshot));
    await store.expectProfileVisible(snapshot.id, snapshot, { exact: true });
    await store.expectHandleResolvesTo(ids.handleQuery('READER'), snapshot);
    await store.expectHandleUnknown(ids.handle('read'));
  });

  it.each(['without-aliases', 'without-lifetimes'] as const)(
    'upgrades an existing Profile index %s without losing stored Profiles',
    async (legacy) => {
      const ids = store.aliases();
      const existing = createSearchFixture();
      await existing.connect();
      const snapshot = profile(ids, 'legacy');
      let upgraded: Awaited<ReturnType<typeof acquireSearchFixture>> | undefined;
      try {
        await store.createLegacyProfileIndex(existing.index('profiles'), legacy);
        await store.indexDocument(
          existing.index('profiles'),
          snapshot.id,
          snapshot as unknown as Record<string, unknown>
        );
        upgraded = await acquireSearchFixture(existing.options);
        expect(await Effect.runPromise(upgraded.adapter.read.profile(snapshot.id))).toEqual(
          snapshot
        );
        const withAlias = {
          ...snapshot,
          version: 2,
          aliases: [
            {
              handle: ids.handle('legacy-alias'),
              claimGeneration: 1,
              createdAt: DEFAULT_TIMESTAMP,
              expiresAt: null,
            },
          ],
        };
        await Effect.runPromise(upgraded.project.record(buildProfilePublished(withAlias)));
        expect(
          await Effect.runPromise(
            upgraded.adapter.read.profileByHandle(withAlias.aliases[0].handle)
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
    const ids = store.aliases();
    const original = profile(ids, 'artist');
    await publish(original);
    const current = {
      ...original,
      displayName: 'Current',
      handle: ids.handle('current'),
      biographyMarkdown: 'Updated biography',
      pictureAssetId: ids.asset('picture-2'),
      version: 2,
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    await publish(current);
    await store.expectProfileVisible(original.id, current, { exact: true });
    await store.expectHandleUnknown(original.handle);
    await store.expectHandleResolvesTo(current.handle, current);
  });

  it('retains alias snapshots and their lifetime metadata across every read boundary', async () => {
    const ids = store.aliases();
    const snapshot = profile(ids, 'owner', {
      handle: ids.handle('current'),
      claimGeneration: 4,
      aliases: [
        { handle: ids.handle('retained'), claimGeneration: 1 },
        {
          handle: ids.handle('lifetime'),
          claimGeneration: 2,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt: null,
        },
        {
          handle: ids.handle('scheduled'),
          claimGeneration: 3,
          expiresAt: '2099-01-01T00:00:00.000Z',
        },
      ],
    });
    await publish(snapshot);
    await store.expectProfileVisible(snapshot.id, snapshot, { exact: true });
    await store.expectHandleResolvesTo(ids.handleQuery('LIFETIME'), snapshot);
    expect(await store.readProfiles([snapshot.id])).toEqual([snapshot]);
  });

  it('compares the requested claim generation rather than unrelated Handles or aliases', async () => {
    const ids = store.aliases();
    const stale = profile(ids, 'stale', {
      handle: ids.handle('unrelated'),
      claimGeneration: 100,
      aliases: [
        { handle: ids.handle('reclaimed-current'), claimGeneration: 10 },
        { handle: ids.handle('reclaimed-former'), claimGeneration: 20 },
        { handle: ids.handle('unrelated-alias'), claimGeneration: 99 },
      ],
    });
    const current = profile(ids, 'current-winner', {
      handle: ids.handle('reclaimed-current'),
      claimGeneration: 11,
    });
    const alias = profile(ids, 'alias-winner', {
      handle: ids.handle('new-owner'),
      claimGeneration: 40,
      aliases: [{ handle: ids.handle('reclaimed-former'), claimGeneration: 21 }],
    });
    await publish(stale);
    await publish(current);
    await publish(alias);
    await store.expectHandleResolvesTo(ids.handle('reclaimed-current'), current);
    await store.expectHandleResolvesTo(ids.handle('reclaimed-former'), alias);
  });

  effectIt.effect('stops resolving only the expired matching alias at its exact deadline', () =>
    Effect.gen(function* () {
      const ids = store.aliases();
      const expiresAt = '2030-01-02T12:00:00.000Z';
      const aliasHandle = ids.handle('expiring');
      const legacyHandle = ids.handle('legacy');
      const retainedHandle = ids.handle('retained');
      const snapshot = profile(ids, 'owner', {
        aliases: [
          { handle: aliasHandle, claimGeneration: 1, expiresAt },
          { handle: legacyHandle, claimGeneration: 2 },
          { handle: retainedHandle, claimGeneration: 3, expiresAt: null },
        ],
      });
      yield* Effect.promise(() => publish(snapshot));
      const deadline = DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt));
      yield* TestClock.setTime(deadline - 1);
      expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toEqual(snapshot);
      yield* TestClock.setTime(deadline);
      expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toBeNull();
      expect(yield* store.fixture.adapter.read.profileByHandle(legacyHandle)).toEqual(snapshot);
      expect(yield* store.fixture.adapter.read.profileByHandle(retainedHandle)).toEqual(snapshot);
      expect(yield* store.fixture.adapter.read.profileByHandle(snapshot.handle)).toEqual(snapshot);
    })
  );

  it('preserves authored Biography and picture removal when older snapshots replay', async () => {
    const ids = store.aliases();
    const authored =
      '## My work\n\n**Night skies** 🌌\n\n`<em>literal code</em>`\n\n![Aurora](wallpaper:wallpaper-1)';
    const initial = profile(ids, 'author', {
      biographyMarkdown: authored,
      pictureAssetId: ids.asset('imported'),
    });
    await publish(initial);
    expect((await store.readProfile(initial.id))?.biographyMarkdown).toBe(authored);
    const replaced = { ...initial, pictureAssetId: ids.asset('uploaded'), version: 2 };
    await publish(replaced);
    const removed = { ...replaced, biographyMarkdown: '', pictureAssetId: null, version: 3 };
    await publish(removed);
    store.expectIgnored(await publish(replaced));
    store.expectIgnored(await publish(initial));
    await store.expectProfileVisible(initial.id, removed, { exact: true });
  });

  effectIt.effect(
    'cancels alias expiry and restores released claims without stale replay undoing either',
    () =>
      Effect.gen(function* () {
        const ids = store.aliases();
        const expiresAt = '2030-01-02T12:00:00.000Z';
        const aliasHandle = ids.handle('reactivated');
        const scheduledAlias = {
          handle: aliasHandle,
          claimGeneration: 1,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt,
        };
        const scheduled = profile(ids, 'owner', {
          aliases: [scheduledAlias],
          version: 2,
        });
        yield* Effect.promise(() => publish(scheduled));
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)));
        expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toBeNull();

        const reactivated = {
          ...scheduled,
          version: 3,
          aliases: [{ ...scheduledAlias, expiresAt: null }],
        };
        yield* Effect.promise(() => publish(reactivated));
        expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toEqual(reactivated);

        const released = { ...reactivated, version: 4, aliases: [] };
        yield* Effect.promise(() => publish(released));
        expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toBeNull();

        const restored = {
          ...reactivated,
          version: 5,
          aliases: [{ ...reactivated.aliases[0], claimGeneration: 6 }],
        };
        yield* Effect.promise(() => publish(restored));
        store.expectIgnored(yield* Effect.promise(() => publish(released)));
        store.expectIgnored(yield* Effect.promise(() => publish(scheduled)));
        expect(yield* store.fixture.adapter.read.profileByHandle(aliasHandle)).toEqual(restored);
      })
  );

  it('ignores stale and duplicate profile versions atomically', async () => {
    const ids = store.aliases();
    const current = profile(ids, 'versioned', { version: 3, displayName: 'Current' });
    await publish(current);
    store.expectIgnored(await publish({ ...current, version: 2, displayName: 'Stale' }));
    store.expectIgnored(await publish({ ...current, displayName: 'Duplicate overwrite' }));
    await store.expectProfileVisible(current.id, current, { exact: true });
  });

  it('converges on the greatest profile version during concurrent writes', async () => {
    const ids = store.aliases();
    const original = profile(ids, 'concurrent');
    await Promise.all([
      publish(original),
      publish({ ...original, version: 3 }),
      publish({ ...original, version: 2 }),
    ]);
    await store.expectProfileVisible(original.id, { version: 3 });
  });

  it('accepts an updated profile before its created event', async () => {
    const ids = store.aliases();
    const latest = profile(ids, 'out-of-order', { version: 2 });
    await publish(latest);
    await publish({ ...latest, version: 1 });
    await store.expectProfileVisible(latest.id, latest, { exact: true });
  });

  it('chooses the latest handle claim when snapshots temporarily share a handle', async () => {
    const ids = store.aliases();
    const sharedHandle = ids.handle('reclaimed');
    const original = profile(ids, 'original', { handle: sharedHandle, claimGeneration: 1 });
    const current = profile(ids, 'current', { handle: sharedHandle, claimGeneration: 2 });
    await publish(current);
    await publish(original);
    await store.expectHandleResolvesTo(sharedHandle, current);
  });

  it('returns null for missing IDs and handles', async () => {
    const ids = store.aliases();
    await store.expectProfileAbsent(ids.profile('missing'));
    await store.expectHandleUnknown(ids.handle('missing'));
  });

  it('preserves duplicate IDs, input order and missing slots in batch reads', async () => {
    const ids = store.aliases();
    const first = profile(ids, 'first');
    const second = profile(ids, 'second');
    await publish(first);
    await publish(second);
    expect(
      await store.readProfiles([second.id, first.id, ids.profile('missing'), second.id])
    ).toEqual([second, first, null, second]);
    expect(await store.readProfiles([])).toEqual([]);
  });

  it('rejects malformed stored profiles at each read boundary', async () => {
    const ids = store.aliases();
    const id = ids.profile('malformed');
    const handle = ids.handle('malformed');
    await store.indexDocument(store.options.profileIndex, id, {
      id,
      handle,
      claimGeneration: 1,
    });
    await store.expectCatalogueUnavailable(store.fixture.adapter.read.profile(id));
    await store.expectCatalogueUnavailable(store.fixture.adapter.read.profileByHandle(handle));
    await store.expectCatalogueUnavailable(store.fixture.adapter.read.profiles([id]));
  });

  it('attaches compact qualified HDR facts from asset.capabilities across all Profile reads', async () => {
    const ids = store.aliases();
    const announce = (
      assetId: string,
      revision: string,
      opts:
        | { terminal: true }
        | { terminal?: false; gamut: 'p3' | 'rec2020' | null; motion?: 'static' | 'animated' }
    ) =>
      store.record({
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

    const beforeAsset = ids.asset('hdr-before');
    const afterAsset = ids.asset('hdr-after');
    // Capabilities announced before the Profile joins.
    await announce(beforeAsset, '1', { gamut: 'p3' });
    const first = profile(ids, 'hdr-1', {
      displayName: 'HDR Alpha',
      handle: ids.handle('hdr-alpha'),
      pictureAssetId: beforeAsset,
    });
    const second = profile(ids, 'hdr-2', {
      displayName: 'HDR Beta',
      handle: ids.handle('hdr-beta'),
      pictureAssetId: afterAsset,
    });
    await publish(first);
    await publish(second);
    // Capabilities announced after the Profile joins.
    await announce(afterAsset, '1', { gamut: 'rec2020' });

    expect(await store.readProfile(first.id)).toEqual({
      ...first,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' },
    });
    expect(await store.readProfileByHandle(second.handle)).toEqual({
      ...second,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
    });
    expect(await store.readProfiles([first.id, second.id, first.id])).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
    ]);
    const searched = await store.searchProfiles({ query: `${ids.handle('hdr')}-`, size: 10 });
    expect(searched.entries.map((entry) => entry.profile)).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
    ]);

    // In-place replacement updates HDR gamut and clears HDR when replaced by SDR or deleted.
    await announce(beforeAsset, '2', { gamut: 'rec2020' });
    expect((await store.readProfile(first.id))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'rec2020',
    });
    await announce(beforeAsset, '3', { gamut: null });
    expect((await store.readProfile(first.id))?.pictureHdr).toBeUndefined();
    await announce(afterAsset, '2', { terminal: true });
    expect((await store.readProfile(second.id))?.pictureHdr).toBeUndefined();
  });
});
