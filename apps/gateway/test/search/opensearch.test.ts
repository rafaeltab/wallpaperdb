import { metrics } from '@opentelemetry/api';
import { Effect, Fiber, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSearchLayer } from '../../src/adapters/opensearch/index.js';
import {
  COLOR_UTILITY_VERSION,
  type ColorDescriptor,
  type SearchSelection,
} from '../../src/capabilities/catalogue/index.js';
import { catalogueDomainContract } from '../dsl/contracts/catalogue-domain-contract.js';
import { originalOnlyDelivery } from '../dsl/domain/assets.js';
import { DEFAULT_TIMESTAMP } from '../dsl/domain/catalogue.js';
import { colorFixture } from '../dsl/domain/color-reference.js';
import {
  buildAssetCapabilitiesAnnounced,
  buildAssetColorsMeasured,
  buildWallpaperPublished,
} from '../dsl/domain/events.js';
import { gatewayDsl } from '../dsl/index.js';
import { startFaultyProjectionProxy } from '../dsl/protocols/search-fault-proxies.js';
import { acquireSearchFixture } from '../search-fixture.js';
import { drivenAdapterIntegrationTests } from '../tags.js';

describe('Catalogue domain contract (OpenSearch driver)', drivenAdapterIntegrationTests, () => {
  const dsl = gatewayDsl.catalogue.withOpenSearch();
  beforeAll(() => dsl.driver.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => dsl.close());

  catalogueDomainContract(async () => dsl, { release: async () => {} });
});

const colors = colorFixture.descriptor;

const measured = (id: string, occurredAt = DEFAULT_TIMESTAMP, name?: 'dark-red') =>
  buildAssetColorsMeasured(`asset-${id}`, `source-${id}`, { occurredAt, name });

describe('OpenSearch catalogue port contract', drivenAdapterIntegrationTests, () => {
  const store = gatewayDsl.openSearch.live();
  beforeAll(() => store.connect(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => store.disconnect());

  async function publish(id: string, owner = id) {
    const first = await store.record(buildWallpaperPublished(id, { profileId: owner }));
    const second = await store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
    return first._tag === 'Completed' || second._tag === 'Completed'
      ? ({ _tag: 'Completed' } as const)
      : ({ _tag: 'Ignored' } as const);
  }

  function addColors(id: string, descriptor: ColorDescriptor = colors, time = DEFAULT_TIMESTAMP) {
    return store.record({ ...measured(id, time), descriptor });
  }

  const bank = (id: string) => store.readColorUtilityBank(id);

  const search = (selection: Partial<SearchSelection>) =>
    store.searchWallpapers({ size: 10, sortOrder: 'asc', ...selection });

  it('accepts an existing complete wallpaper mapping with implicit native defaults', async () => {
    const existing = await acquireSearchFixture(store.options);
    try {
      expect(await Effect.runPromise(existing.adapter.check())).toBe(true);
    } finally {
      await existing.dispose();
    }
  });

  it.each([
    'strict_date_optional_time',
    'strict_date_optional_time_nanos',
    'date_optional_time',
    'epoch_millis||strict_date_optional_time',
  ])('accepts ISO-compatible date format %s for projected timestamps', async (format) => {
    const ids = store.aliases();
    const index = store.search.index(ids.index('iso-dates'));
    const probe = ids.wallpaper('probe');
    const projected = ids.wallpaper('projected');
    const owner = ids.profile('owner');
    try {
      await store.createWallpaperIndexWithDateFormat(index, ['uploadedAt', 'updatedAt'], format);
      await store.indexDocument(
        index,
        probe,
        {
          wallpaperId: probe,
          userId: owner,
          uploadedAt: DEFAULT_TIMESTAMP,
          updatedAt: DEFAULT_TIMESTAMP,
        },
        { refresh: false }
      );
      const compatible = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
      try {
        await Effect.runPromise(
          compatible.project.record(
            buildWallpaperPublished(projected, {
              profileId: owner,
              source: 'wallpaperdb/test',
              eventId: ids.event('upload'),
            })
          )
        );
        expect(await store.readSource(index, projected)).toMatchObject({
          uploadedAt: DEFAULT_TIMESTAMP,
          updatedAt: DEFAULT_TIMESTAMP,
        });
      } finally {
        await compatible.dispose();
      }
    } finally {
      await store.deleteIndex(index);
    }
  });

  it.each(['uploadedAt', 'updatedAt'] as const)(
    'rejects an existing %s date mapping that cannot parse ISO timestamps',
    async (field) => {
      const ids = store.aliases();
      const index = store.search.index(ids.index('epoch-millis'));
      const probe = ids.wallpaper('probe');
      try {
        await store.createWallpaperIndexWithDateFormat(index, [field], 'epoch_millis');
        await expect(
          store.indexDocument(
            index,
            probe,
            {
              wallpaperId: probe,
              userId: ids.profile('owner'),
              uploadedAt: DEFAULT_TIMESTAMP,
              updatedAt: DEFAULT_TIMESTAMP,
            },
            { refresh: false }
          )
        ).rejects.toMatchObject({
          meta: { body: { error: { type: 'mapper_parsing_exception' } } },
        });

        const result = await Effect.runPromise(
          Layer.build(openSearchLayer({ ...store.options, wallpaperIndex: index })).pipe(
            Effect.scoped,
            Effect.result
          )
        );
        expect(result._tag).toBe('Failure');
        if (result._tag === 'Failure') {
          expect(result.failure.diagnostic).toMatchObject({
            dependency: 'opensearch',
            operation: 'inspect-index',
            index,
          });
        }
      } finally {
        await store.deleteIndex(index);
      }
    }
  );

  it('publishes a wallpaper and makes the completed write immediately readable', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('published');
    store.expectCompleted(await publish(id));
    await store.expectWallpaperVisible(id, {
      wallpaperId: id,
      profileId: id,
      asset: { id: `asset-${id}` },
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
    });
  });

  it('keeps projection and read outcomes authoritative when metric recording fails', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('telemetry');
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('Metrics unavailable');
      },
    });
    try {
      store.expectCompleted(await publish(id));
      await store.expectWallpaperVisible(id, { wallpaperId: id });
      await store.expectVisibleWallpapers([id], { profileId: id });
      store.expectIgnored(await publish(id));
    } finally {
      metrics.disable();
    }
  });

  it('retains enrichment when a publication is replayed', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('replayed');
    await publish(id);
    await addColors(id);
    store.expectIgnored(await publish(id));
    const persisted = await store.readWallpaperSource(id);
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      colors
    );
  });

  it('durably retains enrichment arriving before publication and hides unfinished wallpapers from readers', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('out-of-order');
    await addColors(id);
    await store.expectWallpaperAbsent(id);
    const before = await search({ size: 100 });
    expect(before.entries).toHaveLength(before.total);
    expect(before.entries.some((entry) => entry.wallpaper.wallpaperId === id)).toBe(false);
    await publish(id);
    await store.expectWallpaperVisible(id, { asset: { id: `asset-${id}` } });
    await store.expectVisibleWallpapers([id], { profileId: id });
  });

  it('retains the first Default Source color snapshot when another measurement is replayed', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('color-order');
    await publish(id);
    const current = measured(id, DEFAULT_TIMESTAMP, 'dark-red').descriptor;
    await addColors(id, current, '2026-02-01T00:00:00.000Z');
    store.expectIgnored(await addColors(id));
    const persisted = await store.readWallpaperSource(id);
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      current
    );
  });

  it('preserves newer enrichment timestamp when publication arrives late', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('late-upload');
    await addColors(id, colors, '2026-02-01T00:00:00.000Z');
    await publish(id);
    await store.expectWallpaperVisible(id, { updatedAt: '2026-02-01T00:00:00.000Z' });
  });

  it('returns null for a missing wallpaper', async () => {
    const ids = store.aliases();
    await store.expectWallpaperAbsent(ids.wallpaper('missing'));
  });

  it('returns an empty page for unmatched filters', async () => {
    const ids = store.aliases();
    expect(await search({ profileId: ids.profile('missing') })).toEqual({ entries: [], total: 0 });
  });

  it('paginates in both directions with stable search-after cursors', async () => {
    const ids = store.aliases();
    const owner = ids.profile('owner');
    const items = [0, 1, 2, 3].map((index) => ids.wallpaper(`item-${index}`));
    for (const id of items) await publish(id, owner);
    const first = await store.expectVisibleWallpapers([items[0], items[1]], {
      profileId: owner,
      size: 2,
    });
    const second = await store.expectVisibleWallpapers([items[2], items[3]], {
      profileId: owner,
      size: 2,
      searchAfter: first.entries.at(-1)?.cursor,
    });
    await store.expectVisibleWallpapers([items[1], items[0]], {
      profileId: owner,
      size: 2,
      searchAfter: second.entries[0]?.cursor,
      sortOrder: 'desc',
    });
  });

  it.each([
    { mode: 'conflict' as const, attempts: 6 },
    { mode: 'unavailable' as const, attempts: 1 },
  ])('never marks rejected writes ready and bounds $mode attempts', async ({ mode, attempts }) => {
    const ids = store.aliases();
    const id = ids.wallpaper('fault');
    await publish(id);
    const fault = await startFaultyProjectionProxy(store.options, id, mode);
    try {
      await store.expectProjectionUnavailable(fault.project.record(measured(id)));
      expect(fault.writes()).toBe(attempts);
      const stored = await store.readWallpaperSource(id);
      expect(stored?.colorReady).toBeUndefined();
      expect(stored?.colorSnapshot).toBeUndefined();
      await addColors(id);
      expect(await bank(id)).toEqual(colorFixture.utilities);
    } finally {
      await fault.dispose();
    }
  });

  it('replays an ambiguously acknowledged complete write without another write', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('ambiguous');
    await publish(id);
    const fault = await startFaultyProjectionProxy(store.options, id, 'ambiguous');
    try {
      await store.expectProjectionUnavailable(fault.project.record(measured(id)));
      expect(await bank(id)).toEqual(colorFixture.utilities);
      store.expectIgnored(await Effect.runPromise(fault.project.record(measured(id))));
      expect(fault.writes()).toBe(1);
    } finally {
      await fault.dispose();
    }
  });

  it('keeps interrupted work ineligible until a complete retry commits', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('interrupted');
    await publish(id);
    const fault = await startFaultyProjectionProxy(store.options, id, 'stall');
    try {
      const write = Effect.runFork(fault.project.record(measured(id)));
      await expect.poll(fault.writes).toBe(1);
      await Effect.runPromise(Fiber.interrupt(write));
      expect(write.pollUnsafe()?._tag).toBe('Failure');
      expect((await store.readWallpaperSource(id))?.colorReady).toBeUndefined();
      await addColors(id);
      expect(await bank(id)).toEqual(colorFixture.utilities);
    } finally {
      await fault.dispose();
    }
  });

  it('stores every complete utility as indexed float doc values without utility source', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('bank-parity');
    await publish(id);
    await addColors(id);
    expect(await bank(id)).toEqual(colorFixture.utilities);
    const stored = await store.readWallpaperSource(id);
    expect(stored?.utilities).toBeUndefined();
    expect(stored?.colorHistogram).toBeUndefined();
    expect(stored?.colorReady).toBe(COLOR_UTILITY_VERSION);

    const mapping = await store.getIndexMapping(store.options.wallpaperIndex);
    const utilities = mapping.properties.utilities;
    expect(Object.keys(utilities.properties)).toHaveLength(10044);
    expect(Object.values(utilities.properties)).toEqual(Array(10044).fill({ type: 'float' }));
  });

  it('keeps the entire utility bank after interleaved metadata updates and duplicate colors', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('metadata-bank');
    await addColors(id);
    await Promise.all([
      publish(id),
      store.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2')),
    ]);
    store.expectIgnored(await addColors(id));
    expect(await bank(id)).toEqual(colorFixture.utilities);
    await store.expectWallpaperVisible(id, { asset: { id: `asset-${id}` } });
  });

  it('preserves valid stored timestamp representations and fractional precision', async () => {
    const ids = store.aliases();
    const id = ids.wallpaper('timestamp');
    const assetId = ids.asset('timestamp');
    const owner = ids.profile('owner');
    for (const uploadedAt of [
      '2024-02-29T12:34:56.123456Z',
      '2000-02-29T12:34Z',
      '2026-01-01T00:00:00Z',
    ]) {
      await store.indexWallpaperDocument(id, {
        wallpaperId: id,
        userId: owner,
        asset: {
          assetId,
          deliverable: true,
          revision: '1',
          snapshot: {
            assetId,
            revision: '1',
            terminal: false,
            ...originalOnlyDelivery,
          },
        },
        uploadedAt,
        updatedAt: DEFAULT_TIMESTAMP,
      });
      expect((await store.readWallpaper(id))?.uploadedAt).toBe(uploadedAt);
    }
  });

  it('translates a rejected storage mutation into a permanent application outcome', async () => {
    const ids = store.aliases();
    const strictIndex = store.search.index(ids.index('strict-wallpapers'));
    const strict = await acquireSearchFixture({ ...store.options, wallpaperIndex: strictIndex });
    await store.deleteIndex(strictIndex);
    await store.createIndex(strictIndex, { mappings: { dynamic: 'strict', properties: {} } });
    try {
      store.expectRejected(
        await Effect.runPromise(
          strict.project.record(
            buildWallpaperPublished(ids.wallpaper('rejected'), {
              profileId: ids.profile('owner'),
              source: 'wallpaperdb/test',
              eventId: ids.event('rejected'),
            })
          )
        ),
        'invalid-projection'
      );
    } finally {
      await strict.dispose();
    }
  });

  it('retains typed projection and catalogue failures for unavailable storage', async () => {
    const ids = store.aliases();
    const closedIndex = store.search.index(ids.index('closed-wallpapers'));
    const missing = await acquireSearchFixture({ ...store.options, wallpaperIndex: closedIndex });
    const id = ids.wallpaper('retry');
    await store.closeIndex(closedIndex);
    try {
      await store.expectProjectionUnavailable(
        missing.project.record(
          buildWallpaperPublished(id, {
            profileId: ids.profile('owner'),
            source: 'wallpaperdb/test',
            eventId: ids.event('retry'),
          })
        )
      );
      await store.expectCatalogueUnavailable(missing.adapter.read.wallpaper(id));
    } finally {
      await missing.dispose();
    }
  });

  it('distinguishes an unavailable index from an absent catalogue record', async () => {
    const ids = store.aliases();
    const absentWallpapers = store.search.index(ids.index('absent-wallpapers'));
    const absentProfiles = store.search.index(ids.index('absent-profiles'));
    const missing = await acquireSearchFixture({
      ...store.options,
      wallpaperIndex: absentWallpapers,
      profileIndex: absentProfiles,
    });
    await store.deleteIndex([absentWallpapers, absentProfiles]);
    try {
      await store.expectCatalogueUnavailable(
        missing.adapter.read.wallpaper(ids.wallpaper('missing'))
      );
      await store.expectCatalogueUnavailable(missing.adapter.read.profile(ids.profile('missing')));
    } finally {
      await missing.dispose();
    }
  });
});
