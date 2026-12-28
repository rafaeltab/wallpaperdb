import { metrics } from '@opentelemetry/api';
import { Effect, Fiber, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSearchLayer } from '../../src/adapters/opensearch/index.js';
import {
  COLOR_UTILITY_VERSION,
  type ColorDescriptor,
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
import type { AliasedOpenSearchDsl } from '../dsl/opensearch-dsl.js';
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

  async function publish(scope: AliasedOpenSearchDsl, id: string, owner = id) {
    const first = await scope.record(buildWallpaperPublished(id, { profileId: owner }));
    const second = await scope.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '1'));
    return first._tag === 'Completed' || second._tag === 'Completed'
      ? ({ _tag: 'Completed' } as const)
      : ({ _tag: 'Ignored' } as const);
  }

  function addColors(
    scope: AliasedOpenSearchDsl,
    id: string,
    descriptor: ColorDescriptor = colors,
    time = DEFAULT_TIMESTAMP
  ) {
    return scope.record({ ...measured(id, time), descriptor });
  }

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
    const scope = store.scoped();
    const index = scope.index('iso-dates');
    const { aliases } = scope;
    try {
      await store.createWallpaperIndexWithDateFormat(index, ['uploadedAt', 'updatedAt'], format);
      await scope.indexWallpaperDocument(
        'probe',
        {
          wallpaperId: aliases.wallpaper('probe'),
          userId: aliases.profile('owner'),
          uploadedAt: DEFAULT_TIMESTAMP,
          updatedAt: DEFAULT_TIMESTAMP,
        },
        { index, refresh: false }
      );
      const compatible = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
      try {
        await Effect.runPromise(
          scope.through(compatible).project.record(
            buildWallpaperPublished('projected', {
              profileId: 'owner',
              source: 'wallpaperdb/test',
              eventId: 'upload',
            })
          )
        );
        expect(await scope.readWallpaperSource('projected', index)).toMatchObject({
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
      const scope = store.scoped();
      const index = scope.index('epoch-millis');
      const { aliases } = scope;
      try {
        await store.createWallpaperIndexWithDateFormat(index, [field], 'epoch_millis');
        await expect(
          scope.indexWallpaperDocument(
            'probe',
            {
              wallpaperId: aliases.wallpaper('probe'),
              userId: aliases.profile('owner'),
              uploadedAt: DEFAULT_TIMESTAMP,
              updatedAt: DEFAULT_TIMESTAMP,
            },
            { index, refresh: false }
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
    const scope = store.scoped();
    const id = 'published';
    scope.expectCompleted(await publish(scope, id));
    await scope.expectWallpaperVisible(id, {
      wallpaperId: id,
      profileId: id,
      asset: { id: `asset-${id}` },
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
    });
  });

  it('keeps projection and read outcomes authoritative when metric recording fails', async () => {
    const scope = store.scoped();
    const id = 'telemetry';
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('Metrics unavailable');
      },
    });
    try {
      scope.expectCompleted(await publish(scope, id));
      await scope.expectWallpaperVisible(id, { wallpaperId: id });
      await scope.expectVisibleWallpapers([id], { profileId: id });
      scope.expectIgnored(await publish(scope, id));
    } finally {
      metrics.disable();
    }
  });

  it('retains enrichment when a publication is replayed', async () => {
    const scope = store.scoped();
    const id = 'replayed';
    await publish(scope, id);
    await addColors(scope, id);
    scope.expectIgnored(await publish(scope, id));
    const persisted = await scope.readWallpaperSource(id);
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      colors
    );
  });

  it('durably retains enrichment arriving before publication and hides unfinished wallpapers from readers', async () => {
    const scope = store.scoped();
    const id = 'out-of-order';
    await addColors(scope, id);
    await scope.expectWallpaperAbsent(id);
    const before = await scope.searchWallpapers({ size: 100 });
    expect(before.entries).toHaveLength(before.total);
    expect(before.entries.some((entry) => entry.wallpaper.wallpaperId === id)).toBe(false);
    await publish(scope, id);
    await scope.expectWallpaperVisible(id, { asset: { id: `asset-${id}` } });
    await scope.expectVisibleWallpapers([id], { profileId: id });
  });

  it('retains the first Default Source color snapshot when another measurement is replayed', async () => {
    const scope = store.scoped();
    const id = 'color-order';
    await publish(scope, id);
    const current = measured(id, DEFAULT_TIMESTAMP, 'dark-red').descriptor;
    await addColors(scope, id, current, '2026-02-01T00:00:00.000Z');
    scope.expectIgnored(await addColors(scope, id));
    const persisted = await scope.readWallpaperSource(id);
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      current
    );
  });

  it('preserves newer enrichment timestamp when publication arrives late', async () => {
    const scope = store.scoped();
    const id = 'late-upload';
    await addColors(scope, id, colors, '2026-02-01T00:00:00.000Z');
    await publish(scope, id);
    await scope.expectWallpaperVisible(id, { updatedAt: '2026-02-01T00:00:00.000Z' });
  });

  it('returns null for a missing wallpaper', async () => {
    const scope = store.scoped();
    await scope.expectWallpaperAbsent('missing');
  });

  it('returns an empty page for unmatched filters', async () => {
    const scope = store.scoped();
    expect(await scope.searchWallpapers({ profileId: 'missing' })).toEqual({
      entries: [],
      total: 0,
    });
  });

  it('paginates in both directions with stable search-after cursors', async () => {
    const scope = store.scoped();
    const owner = 'owner';
    const items = [0, 1, 2, 3].map((index) => `item-${index}`);
    for (const id of items) await publish(scope, id, owner);
    const first = await scope.expectVisibleWallpapers([items[0], items[1]], {
      profileId: owner,
      size: 2,
    });
    const second = await scope.expectVisibleWallpapers([items[2], items[3]], {
      profileId: owner,
      size: 2,
      searchAfter: first.entries.at(-1)?.cursor,
    });
    await scope.expectVisibleWallpapers([items[1], items[0]], {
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
    const scope = store.scoped();
    const id = 'fault';
    await publish(scope, id);
    const fault = await startFaultyProjectionProxy(
      store.options,
      scope.aliases.wallpaper(id),
      mode
    );
    try {
      await scope.expectProjectionUnavailable(scope.through(fault).project.record(measured(id)));
      expect(fault.writes.value).toBe(attempts);
      const stored = await scope.readWallpaperSource(id);
      expect(stored?.colorReady).toBeUndefined();
      expect(stored?.colorSnapshot).toBeUndefined();
      await addColors(scope, id);
      expect(await scope.readColorUtilityBank(id)).toEqual(colorFixture.utilities);
    } finally {
      await fault.dispose();
    }
  });

  it('replays an ambiguously acknowledged complete write without another write', async () => {
    const scope = store.scoped();
    const id = 'ambiguous';
    await publish(scope, id);
    const fault = await startFaultyProjectionProxy(
      store.options,
      scope.aliases.wallpaper(id),
      'ambiguous'
    );
    try {
      await scope.expectProjectionUnavailable(scope.through(fault).project.record(measured(id)));
      expect(await scope.readColorUtilityBank(id)).toEqual(colorFixture.utilities);
      scope.expectIgnored(
        await Effect.runPromise(scope.through(fault).project.record(measured(id)))
      );
      expect(fault.writes.value).toBe(1);
    } finally {
      await fault.dispose();
    }
  });

  it('keeps interrupted work ineligible until a complete retry commits', async () => {
    const scope = store.scoped();
    const id = 'interrupted';
    await publish(scope, id);
    const fault = await startFaultyProjectionProxy(
      store.options,
      scope.aliases.wallpaper(id),
      'stall'
    );
    try {
      const write = Effect.runFork(scope.through(fault).project.record(measured(id)));
      await fault.writes.waitFor(1);
      await Effect.runPromise(Fiber.interrupt(write));
      expect(write.pollUnsafe()?._tag).toBe('Failure');
      expect((await scope.readWallpaperSource(id))?.colorReady).toBeUndefined();
      await addColors(scope, id);
      expect(await scope.readColorUtilityBank(id)).toEqual(colorFixture.utilities);
    } finally {
      await fault.dispose();
    }
  });

  it('stores every complete utility as indexed float doc values without utility source', async () => {
    const scope = store.scoped();
    const id = 'bank-parity';
    await publish(scope, id);
    await addColors(scope, id);
    expect(await scope.readColorUtilityBank(id)).toEqual(colorFixture.utilities);
    const stored = await scope.readWallpaperSource(id);
    expect(stored?.utilities).toBeUndefined();
    expect(stored?.colorHistogram).toBeUndefined();
    expect(stored?.colorReady).toBe(COLOR_UTILITY_VERSION);

    const mapping = await store.getIndexMapping(store.options.wallpaperIndex);
    const utilities = mapping.properties.utilities;
    expect(Object.keys(utilities.properties)).toHaveLength(10044);
    expect(Object.values(utilities.properties)).toEqual(Array(10044).fill({ type: 'float' }));
  });

  it('keeps the entire utility bank after interleaved metadata updates and duplicate colors', async () => {
    const scope = store.scoped();
    const id = 'metadata-bank';
    await addColors(scope, id);
    await Promise.all([
      publish(scope, id),
      scope.record(buildAssetCapabilitiesAnnounced(`asset-${id}`, '2')),
    ]);
    scope.expectIgnored(await addColors(scope, id));
    expect(await scope.readColorUtilityBank(id)).toEqual(colorFixture.utilities);
    await scope.expectWallpaperVisible(id, { asset: { id: `asset-${id}` } });
  });

  it('preserves valid stored timestamp representations and fractional precision', async () => {
    const scope = store.scoped();
    const id = 'timestamp';
    const wallpaperId = scope.aliases.wallpaper(id);
    const assetId = scope.aliases.asset(id);
    const userId = scope.aliases.profile('owner');
    for (const uploadedAt of [
      '2024-02-29T12:34:56.123456Z',
      '2000-02-29T12:34Z',
      '2026-01-01T00:00:00Z',
    ]) {
      await scope.indexWallpaperDocument(id, {
        wallpaperId,
        userId,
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
      expect((await scope.readWallpaper(id))?.uploadedAt).toBe(uploadedAt);
    }
  });

  it('translates a rejected storage mutation into a permanent application outcome', async () => {
    const scope = store.scoped();
    const strictIndex = scope.index('strict-wallpapers');
    const strict = await acquireSearchFixture({ ...store.options, wallpaperIndex: strictIndex });
    await store.deleteIndex(strictIndex);
    await store.createIndex(strictIndex, { mappings: { dynamic: 'strict', properties: {} } });
    try {
      scope.expectRejected(
        await Effect.runPromise(
          scope.through(strict).project.record(
            buildWallpaperPublished('rejected', {
              profileId: 'owner',
              source: 'wallpaperdb/test',
              eventId: 'rejected',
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
    const scope = store.scoped();
    const closedIndex = scope.index('closed-wallpapers');
    const missing = await acquireSearchFixture({ ...store.options, wallpaperIndex: closedIndex });
    const id = 'retry';
    await store.closeIndex(closedIndex);
    try {
      await scope.expectProjectionUnavailable(
        scope.through(missing).project.record(
          buildWallpaperPublished(id, {
            profileId: 'owner',
            source: 'wallpaperdb/test',
            eventId: 'retry',
          })
        )
      );
      await scope.expectCatalogueUnavailable(scope.through(missing).read.wallpaper(id));
    } finally {
      await missing.dispose();
    }
  });

  it('distinguishes an unavailable index from an absent catalogue record', async () => {
    const scope = store.scoped();
    const absentWallpapers = scope.index('absent-wallpapers');
    const absentProfiles = scope.index('absent-profiles');
    const missing = await acquireSearchFixture({
      ...store.options,
      wallpaperIndex: absentWallpapers,
      profileIndex: absentProfiles,
    });
    await store.deleteIndex([absentWallpapers, absentProfiles]);
    try {
      await scope.expectCatalogueUnavailable(scope.through(missing).read.wallpaper('missing'));
      await scope.expectCatalogueUnavailable(scope.through(missing).read.profile('missing'));
    } finally {
      await missing.dispose();
    }
  });
});
