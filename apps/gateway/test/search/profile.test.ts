import { it as effectIt } from '@effect/vitest';
import { DateTime, Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Profile } from '../../src/capabilities/catalogue/index.js';
import { defaultOutputLimits } from '../dsl/domain/assets.js';
import { buildProfile, DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { buildProfilePublished } from '../dsl/domain/events.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import { acquireSearchFixture, createSearchFixture } from '../search-fixture.js';

function profile(id: string, overrides: Partial<Profile> = {}): Profile {
  return buildProfile(id, id, { displayName: id, ...overrides });
}

describe('OpenSearch profile projection port contract', drivenAdapterIntegrationTests, () => {
  const store = openSearchDsl.live();
  beforeAll(() => store.connect(), openSearchDsl.setupTimeout);
  afterAll(() => store.disconnect());

  const publish = (snapshot: Profile) =>
    store.record(buildProfilePublished(snapshot, { occurredAt: snapshot.updatedAt }));

  it('stores and reads the gateway-owned profile snapshot', async () => {
    const snapshot = profile('profile-reader', {
      displayName: 'Reader',
      biographyMarkdown: 'A biography',
      pictureAssetId: 'picture-1',
    });
    expect(await publish(snapshot)).toEqual({ _tag: 'Completed' });
    expect(await store.readProfile(snapshot.id)).toEqual(snapshot);
    expect(await store.readProfileByHandle('PROFILE-READER')).toEqual(snapshot);
    expect(await store.readProfileByHandle('profile-read')).toBeNull();
  });

  it.each(['without-aliases', 'without-lifetimes'])(
    'upgrades an existing Profile index %s without losing stored Profiles',
    async (legacy) => {
      const existing = createSearchFixture();
      await existing.connect();
      const snapshot = profile(`legacy-${legacy}`);
      let upgraded: Awaited<ReturnType<typeof acquireSearchFixture>> | undefined;
      try {
        await store.client.indices.create({
          index: existing.index('profiles'),
          body: {
            mappings: {
              properties: {
                id: { type: 'keyword' },
                displayName: { type: 'text' },
                handle: { type: 'keyword' },
                claimGeneration: { type: 'long' },
                biographyMarkdown: { type: 'text', index: false },
                pictureAssetId: { type: 'keyword' },
                version: { type: 'long' },
                createdAt: { type: 'date' },
                updatedAt: { type: 'date' },
                ...(legacy === 'without-lifetimes'
                  ? {
                      aliases: {
                        type: 'nested',
                        properties: {
                          handle: { type: 'keyword' },
                          claimGeneration: { type: 'long' },
                        },
                      },
                    }
                  : {}),
              },
            },
          },
        });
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
              handle: `${snapshot.id}-alias`,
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
        const mapping = await store.client.indices.get({ index: existing.index('profiles') });
        expect(mapping.body[existing.index('profiles')].mappings.properties.aliases).toMatchObject({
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
    const original = profile('profile-updated');
    await publish(original);
    const current = {
      ...original,
      displayName: 'Current',
      handle: 'current-handle',
      biographyMarkdown: 'Updated biography',
      pictureAssetId: 'picture-2',
      version: 2,
      updatedAt: '2026-02-01T00:00:00.000Z',
    };
    await publish(current);
    expect(await store.readProfile(original.id)).toEqual(current);
    expect(await store.readProfileByHandle(original.handle)).toBeNull();
    expect(await store.readProfileByHandle(current.handle)).toEqual(current);
  });

  it('retains alias snapshots and their lifetime metadata across every read boundary', async () => {
    const snapshot = profile('alias-snapshot', {
      handle: 'current-alias-owner',
      claimGeneration: 4,
      aliases: [
        { handle: 'retained-alias', claimGeneration: 1 },
        {
          handle: 'lifetime-alias',
          claimGeneration: 2,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt: null,
        },
        { handle: 'scheduled-alias', claimGeneration: 3, expiresAt: '2099-01-01T00:00:00.000Z' },
      ],
    });
    await publish(snapshot);
    expect(await store.readProfile(snapshot.id)).toEqual(snapshot);
    expect(await store.readProfileByHandle('LIFETIME-ALIAS')).toEqual(snapshot);
    expect(await store.readProfiles([snapshot.id])).toEqual([snapshot]);
  });

  it('compares the requested claim generation rather than unrelated Handles or aliases', async () => {
    const stale = profile('stale-alias-owner', {
      handle: 'unrelated-current',
      claimGeneration: 100,
      aliases: [
        { handle: 'reclaimed-current-alias', claimGeneration: 10 },
        { handle: 'reclaimed-former-alias', claimGeneration: 20 },
        { handle: 'unrelated-alias', claimGeneration: 99 },
      ],
    });
    const current = profile('current-claim-winner', {
      handle: 'reclaimed-current-alias',
      claimGeneration: 11,
    });
    const alias = profile('alias-claim-winner', {
      handle: 'new-alias-owner',
      claimGeneration: 40,
      aliases: [{ handle: 'reclaimed-former-alias', claimGeneration: 21 }],
    });
    await publish(stale);
    await publish(current);
    await publish(alias);
    expect(await store.readProfileByHandle('reclaimed-current-alias')).toEqual(current);
    expect(await store.readProfileByHandle('reclaimed-former-alias')).toEqual(alias);
  });

  effectIt.effect('stops resolving only the expired matching alias at its exact deadline', () =>
    Effect.gen(function* () {
      const expiresAt = '2030-01-02T12:00:00.000Z';
      const snapshot = profile('deadline-owner', {
        aliases: [
          { handle: 'deadline-alias', claimGeneration: 1, expiresAt },
          { handle: 'deadline-legacy', claimGeneration: 2 },
          { handle: 'deadline-retained', claimGeneration: 3, expiresAt: null },
        ],
      });
      yield* Effect.promise(() => publish(snapshot));
      const deadline = DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt));
      yield* TestClock.setTime(deadline - 1);
      expect(yield* store.fixture.adapter.read.profileByHandle('deadline-alias')).toEqual(snapshot);
      yield* TestClock.setTime(deadline);
      expect(yield* store.fixture.adapter.read.profileByHandle('deadline-alias')).toBeNull();
      expect(yield* store.fixture.adapter.read.profileByHandle('deadline-legacy')).toEqual(
        snapshot
      );
      expect(yield* store.fixture.adapter.read.profileByHandle('deadline-retained')).toEqual(
        snapshot
      );
      expect(yield* store.fixture.adapter.read.profileByHandle(snapshot.handle)).toEqual(snapshot);
    })
  );

  it('preserves authored Biography and picture removal when older snapshots replay', async () => {
    const authored =
      '## My work\n\n**Night skies** 🌌\n\n`<em>literal code</em>`\n\n![Aurora](wallpaper:wallpaper-1)';
    const initial = profile('authored-biography', {
      biographyMarkdown: authored,
      pictureAssetId: 'picture-imported',
    });
    await publish(initial);
    expect((await store.readProfile(initial.id))?.biographyMarkdown).toBe(authored);
    const replaced = { ...initial, pictureAssetId: 'picture-uploaded', version: 2 };
    await publish(replaced);
    const removed = { ...replaced, biographyMarkdown: '', pictureAssetId: null, version: 3 };
    await publish(removed);
    expect(await publish(replaced)).toEqual({ _tag: 'Ignored' });
    expect(await publish(initial)).toEqual({ _tag: 'Ignored' });
    expect(await store.readProfile(initial.id)).toEqual(removed);
  });

  effectIt.effect(
    'cancels alias expiry and restores released claims without stale replay undoing either',
    () =>
      Effect.gen(function* () {
        const expiresAt = '2030-01-02T12:00:00.000Z';
        const scheduledAlias = {
          handle: 'reactivated-alias',
          claimGeneration: 1,
          createdAt: DEFAULT_TIMESTAMP,
          expiresAt,
        };
        const scheduled = profile('reactivated-owner', {
          aliases: [scheduledAlias],
          version: 2,
        });
        yield* Effect.promise(() => publish(scheduled));
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(expiresAt)));
        expect(yield* store.fixture.adapter.read.profileByHandle('reactivated-alias')).toBeNull();

        const reactivated = {
          ...scheduled,
          version: 3,
          aliases: [{ ...scheduledAlias, expiresAt: null }],
        };
        yield* Effect.promise(() => publish(reactivated));
        expect(yield* store.fixture.adapter.read.profileByHandle('reactivated-alias')).toEqual(
          reactivated
        );

        const released = { ...reactivated, version: 4, aliases: [] };
        yield* Effect.promise(() => publish(released));
        expect(yield* store.fixture.adapter.read.profileByHandle('reactivated-alias')).toBeNull();

        const restored = {
          ...reactivated,
          version: 5,
          aliases: [{ ...reactivated.aliases[0], claimGeneration: 6 }],
        };
        yield* Effect.promise(() => publish(restored));
        expect(yield* Effect.promise(() => publish(released))).toEqual({ _tag: 'Ignored' });
        expect(yield* Effect.promise(() => publish(scheduled))).toEqual({ _tag: 'Ignored' });
        expect(yield* store.fixture.adapter.read.profileByHandle('reactivated-alias')).toEqual(
          restored
        );
      })
  );

  it('ignores stale and duplicate profile versions atomically', async () => {
    const current = profile('profile-version', { version: 3, displayName: 'Current' });
    await publish(current);
    expect(await publish({ ...current, version: 2, displayName: 'Stale' })).toEqual({
      _tag: 'Ignored',
    });
    expect(await publish({ ...current, displayName: 'Duplicate overwrite' })).toEqual({
      _tag: 'Ignored',
    });
    expect(await store.readProfile(current.id)).toEqual(current);
  });

  it('converges on the greatest profile version during concurrent writes', async () => {
    const original = profile('profile-concurrent');
    await Promise.all([
      publish(original),
      publish({ ...original, version: 3 }),
      publish({ ...original, version: 2 }),
    ]);
    expect((await store.readProfile(original.id))?.version).toBe(3);
  });

  it('accepts an updated profile before its created event', async () => {
    const latest = profile('updated-before-created', { version: 2 });
    await publish(latest);
    await publish({ ...latest, version: 1 });
    expect(await store.readProfile(latest.id)).toEqual(latest);
  });

  it('chooses the latest handle claim when snapshots temporarily share a handle', async () => {
    const original = profile('original-claim', { handle: 'reclaimed-handle', claimGeneration: 1 });
    const current = profile('current-claim', { handle: 'reclaimed-handle', claimGeneration: 2 });
    await publish(current);
    await publish(original);
    expect(await store.readProfileByHandle('reclaimed-handle')).toEqual(current);
  });

  it('returns null for missing IDs and handles', async () => {
    expect(await store.readProfile('missing-id')).toBeNull();
    expect(await store.readProfileByHandle('missing-handle')).toBeNull();
  });

  it('preserves duplicate IDs, input order and missing slots in batch reads', async () => {
    const first = profile('batch-first');
    const second = profile('batch-second');
    await publish(first);
    await publish(second);
    expect(await store.readProfiles([second.id, first.id, 'missing-batch', second.id])).toEqual([
      second,
      first,
      null,
      second,
    ]);
    expect(await store.readProfiles([])).toEqual([]);
  });

  it('rejects malformed stored profiles at each read boundary', async () => {
    await store.indexDocument(store.options.profileIndex, 'malformed-profile', {
      id: 'malformed-profile',
      handle: 'malformed-profile',
      claimGeneration: 1,
    });
    expect(
      await Effect.runPromise(Effect.flip(store.fixture.adapter.read.profile('malformed-profile')))
    ).toMatchObject({ _tag: 'CatalogueUnavailable' });
    expect(
      await Effect.runPromise(
        Effect.flip(store.fixture.adapter.read.profileByHandle('malformed-profile'))
      )
    ).toMatchObject({ _tag: 'CatalogueUnavailable' });
    expect(
      await Effect.runPromise(
        Effect.flip(store.fixture.adapter.read.profiles(['malformed-profile']))
      )
    ).toMatchObject({ _tag: 'CatalogueUnavailable' });
  });

  it('attaches compact qualified HDR facts from asset.capabilities across all Profile reads', async () => {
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

    // Capabilities announced before the Profile joins.
    await announce('asset_hdr_before', '1', { gamut: 'p3' });
    const first = profile('hdr-owner-1', {
      displayName: 'HDR Alpha',
      handle: 'hdr-alpha',
      pictureAssetId: 'asset_hdr_before',
    });
    const second = profile('hdr-owner-2', {
      displayName: 'HDR Beta',
      handle: 'hdr-beta',
      pictureAssetId: 'asset_hdr_after',
    });
    await publish(first);
    await publish(second);
    // Capabilities announced after the Profile joins.
    await announce('asset_hdr_after', '1', { gamut: 'rec2020' });

    expect(await store.readProfile(first.id)).toEqual({
      ...first,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' },
    });
    expect(await store.readProfileByHandle('hdr-beta')).toEqual({
      ...second,
      pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' },
    });
    expect(await store.readProfiles([first.id, second.id, first.id])).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
    ]);
    const searched = await store.searchProfiles({ query: 'hdr-', size: 10 });
    expect(searched.entries.map((entry) => entry.profile)).toEqual([
      { ...first, pictureHdr: { format: 'avif', motion: 'static', gamut: 'p3' } },
      { ...second, pictureHdr: { format: 'avif', motion: 'static', gamut: 'rec2020' } },
    ]);

    // In-place replacement updates HDR gamut and clears HDR when replaced by SDR or deleted.
    await announce('asset_hdr_before', '2', { gamut: 'rec2020' });
    expect((await store.readProfile(first.id))?.pictureHdr).toEqual({
      format: 'avif',
      motion: 'static',
      gamut: 'rec2020',
    });
    await announce('asset_hdr_before', '3', { gamut: null });
    expect((await store.readProfile(first.id))?.pictureHdr).toBeUndefined();
    await announce('asset_hdr_after', '2', { terminal: true });
    expect((await store.readProfile(second.id))?.pictureHdr).toBeUndefined();
  });
});
