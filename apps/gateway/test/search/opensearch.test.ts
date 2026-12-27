import { metrics } from '@opentelemetry/api';
import { Effect, Fiber, Layer } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openSearchLayer } from '../../src/adapters/opensearch/index.js';
import {
  COLOR_UTILITY_VERSION,
  type ColorDescriptor,
  colorUtilityFields,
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

  async function bank(id: string) {
    const fields: Record<string, number> = {};
    for (let start = 0; start < colorUtilityFields.length; start += 90) {
      const selected = colorUtilityFields.slice(start, start + 90);
      const result = await store.client.search({
        index: store.options.wallpaperIndex,
        body: {
          _source: false,
          query: { term: { wallpaperId: id } },
          size: 1,
          docvalue_fields: [
            'wallpaperId',
            'colorReady',
            ...selected.map((key) => `utilities.${key}`),
          ],
        },
      });
      const hit = result.body.hits.hits[0];
      expect(hit.fields.wallpaperId).toEqual([id]);
      expect(hit.fields.colorReady).toEqual([COLOR_UTILITY_VERSION]);
      for (const key of selected) fields[key] = Math.fround(hit.fields[`utilities.${key}`][0]);
    }
    return fields;
  }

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
    const index = store.search.index(`iso-dates-${format.replaceAll('|', '-').toLowerCase()}`);
    const required = await store.client.indices.getMapping({ index: store.options.wallpaperIndex });
    const mapping = structuredClone(required.body[store.options.wallpaperIndex].mappings);
    mapping.properties.uploadedAt.format = format;
    mapping.properties.updatedAt.format = format;
    try {
      await store.client.indices.create({
        index,
        body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings: mapping },
      });
      await store.client.index({
        index,
        id: 'iso-date-probe',
        body: {
          wallpaperId: 'iso-date-probe',
          userId: 'owner',
          uploadedAt: DEFAULT_TIMESTAMP,
          updatedAt: DEFAULT_TIMESTAMP,
        },
      });
      const compatible = await acquireSearchFixture({ ...store.options, wallpaperIndex: index });
      try {
        await Effect.runPromise(
          compatible.project.record(
            buildWallpaperPublished('iso-date-projection', {
              profileId: 'owner',
              source: 'wallpaperdb/test',
              eventId: 'iso-date-upload',
            })
          )
        );
        const stored = await store.client.get({ index, id: 'iso-date-projection' });
        expect(stored.body._source).toMatchObject({
          uploadedAt: DEFAULT_TIMESTAMP,
          updatedAt: DEFAULT_TIMESTAMP,
        });
      } finally {
        await compatible.dispose();
      }
    } finally {
      await store.client.indices.delete({ index, ignore_unavailable: true });
    }
  });

  it.each(['uploadedAt', 'updatedAt'] as const)(
    'rejects an existing %s date mapping that cannot parse ISO timestamps',
    async (field) => {
      const index = store.search.index(`epoch-millis-${field.toLowerCase()}`);
      const required = await store.client.indices.getMapping({
        index: store.options.wallpaperIndex,
      });
      const mapping = structuredClone(required.body[store.options.wallpaperIndex].mappings);
      mapping.properties[field].format = 'epoch_millis';
      try {
        await store.client.indices.create({
          index,
          body: { settings: { 'index.mapping.total_fields.limit': 10100 }, mappings: mapping },
        });
        await expect(
          store.client.index({
            index,
            id: 'iso-date-probe',
            body: {
              wallpaperId: 'iso-date-probe',
              userId: 'owner',
              uploadedAt: DEFAULT_TIMESTAMP,
              updatedAt: DEFAULT_TIMESTAMP,
            },
          })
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
        await store.client.indices.delete({ index, ignore_unavailable: true });
      }
    }
  );

  it('publishes a wallpaper and makes the completed write immediately readable', async () => {
    expect(await publish('published')).toEqual({ _tag: 'Completed' });
    expect(await store.readWallpaper('published')).toMatchObject({
      wallpaperId: 'published',
      profileId: 'published',
      asset: { id: 'asset-published' },
      uploadedAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
    });
  });

  it('keeps projection and read outcomes authoritative when metric recording fails', async () => {
    metrics.setGlobalMeterProvider({
      getMeter() {
        throw new Error('Metrics unavailable');
      },
    });
    try {
      expect(await publish('telemetry-failure')).toEqual({ _tag: 'Completed' });
      expect((await store.readWallpaper('telemetry-failure'))?.wallpaperId).toBe(
        'telemetry-failure'
      );
      expect((await search({ profileId: 'telemetry-failure' })).entries).toHaveLength(1);
      expect(await publish('telemetry-failure')).toEqual({ _tag: 'Ignored' });
    } finally {
      metrics.disable();
    }
  });

  it('retains enrichment when a publication is replayed', async () => {
    await publish('replayed');
    await addColors('replayed');
    expect(await publish('replayed')).toEqual({ _tag: 'Ignored' });
    const persisted = await store.readWallpaperSource('replayed');
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      colors
    );
  });

  it('durably retains enrichment arriving before publication and hides unfinished wallpapers from readers', async () => {
    await addColors('out-of-order');
    expect(await store.readWallpaper('out-of-order')).toBeNull();
    const before = await search({ size: 100 });
    expect(before.entries).toHaveLength(before.total);
    expect(before.entries.some((entry) => entry.wallpaper.wallpaperId === 'out-of-order')).toBe(
      false
    );
    await publish('out-of-order');
    expect((await store.readWallpaper('out-of-order'))?.asset.id).toBe('asset-out-of-order');
    expect((await search({ profileId: 'out-of-order' })).entries).toHaveLength(1);
  });

  it('retains the first Default Source color snapshot when another measurement is replayed', async () => {
    await publish('color-order');
    const current = measured('color-order', DEFAULT_TIMESTAMP, 'dark-red').descriptor;
    await addColors('color-order', current, '2026-02-01T00:00:00.000Z');
    expect(await addColors('color-order')).toEqual({ _tag: 'Ignored' });
    const persisted = await store.readWallpaperSource('color-order');
    expect((persisted?.colorSnapshot as { descriptor?: unknown } | undefined)?.descriptor).toEqual(
      current
    );
  });

  it('preserves newer enrichment timestamp when publication arrives late', async () => {
    await addColors('late-upload', colors, '2026-02-01T00:00:00.000Z');
    await publish('late-upload');
    expect((await store.readWallpaper('late-upload'))?.updatedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it('returns null for a missing wallpaper', async () => {
    expect(await store.readWallpaper('missing')).toBeNull();
  });

  it('returns an empty page for unmatched filters', async () => {
    expect(await search({ profileId: 'missing-profile' })).toEqual({ entries: [], total: 0 });
  });

  it('paginates in both directions with stable search-after cursors', async () => {
    for (let index = 0; index < 4; index++) await publish(`pagination-${index}`, 'pagination');
    const first = await search({ profileId: 'pagination', size: 2 });
    expect(first.entries.map((entry) => entry.wallpaper.wallpaperId)).toEqual([
      'pagination-0',
      'pagination-1',
    ]);
    const second = await search({
      profileId: 'pagination',
      size: 2,
      searchAfter: first.entries.at(-1)?.cursor,
    });
    expect(second.entries.map((entry) => entry.wallpaper.wallpaperId)).toEqual([
      'pagination-2',
      'pagination-3',
    ]);
    const previous = await search({
      profileId: 'pagination',
      size: 2,
      searchAfter: second.entries[0]?.cursor,
      sortOrder: 'desc',
    });
    expect(previous.entries.map((entry) => entry.wallpaper.wallpaperId)).toEqual([
      'pagination-1',
      'pagination-0',
    ]);
  });

  it.each([
    { mode: 'conflict' as const, attempts: 6 },
    { mode: 'unavailable' as const, attempts: 1 },
  ])('never marks rejected writes ready and bounds $mode attempts', async ({ mode, attempts }) => {
    const id = `fault-${mode}`;
    await publish(id);
    const fault = await store.startFaultyProjectionProxy(id, mode);
    try {
      expect(
        await Effect.runPromise(Effect.flip(fault.project.record(measured(id))))
      ).toMatchObject({ _tag: 'ProjectionUnavailable' });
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
    const id = 'fault-ambiguous';
    await publish(id);
    const fault = await store.startFaultyProjectionProxy(id, 'ambiguous');
    try {
      expect(
        await Effect.runPromise(Effect.flip(fault.project.record(measured(id))))
      ).toMatchObject({ _tag: 'ProjectionUnavailable' });
      expect(await bank(id)).toEqual(colorFixture.utilities);
      expect(await Effect.runPromise(fault.project.record(measured(id)))).toEqual({
        _tag: 'Ignored',
      });
      expect(fault.writes()).toBe(1);
    } finally {
      await fault.dispose();
    }
  });

  it('keeps interrupted work ineligible until a complete retry commits', async () => {
    const id = 'fault-interrupted';
    await publish(id);
    const fault = await store.startFaultyProjectionProxy(id, 'stall');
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
    await publish('bank-parity');
    await addColors('bank-parity');
    expect(await bank('bank-parity')).toEqual(colorFixture.utilities);
    const stored = await store.readWallpaperSource('bank-parity');
    expect(stored?.utilities).toBeUndefined();
    expect(stored?.colorHistogram).toBeUndefined();
    expect(stored?.colorReady).toBe(COLOR_UTILITY_VERSION);

    const mapping = await store.client.indices.getMapping({ index: store.options.wallpaperIndex });
    const utilities = mapping.body[store.options.wallpaperIndex].mappings.properties.utilities;
    expect(Object.keys(utilities.properties)).toHaveLength(10044);
    expect(Object.values(utilities.properties)).toEqual(Array(10044).fill({ type: 'float' }));
  });

  it('keeps the entire utility bank after interleaved metadata updates and duplicate colors', async () => {
    await addColors('metadata-bank');
    await Promise.all([
      publish('metadata-bank'),
      store.record(buildAssetCapabilitiesAnnounced('asset-metadata-bank', '2')),
    ]);
    expect(await addColors('metadata-bank')).toEqual({ _tag: 'Ignored' });
    expect(await bank('metadata-bank')).toEqual(colorFixture.utilities);
    expect((await store.readWallpaper('metadata-bank'))?.asset.id).toBe('asset-metadata-bank');
  });

  it('preserves valid stored timestamp representations and fractional precision', async () => {
    for (const uploadedAt of [
      '2024-02-29T12:34:56.123456Z',
      '2000-02-29T12:34Z',
      '2026-01-01T00:00:00Z',
    ]) {
      await store.client.index({
        index: store.options.wallpaperIndex,
        id: 'timestamp-representation',
        body: {
          wallpaperId: 'timestamp-representation',
          userId: 'owner',
          asset: {
            assetId: 'asset-timestamp',
            deliverable: true,
            revision: '1',
            snapshot: {
              assetId: 'asset-timestamp',
              revision: '1',
              terminal: false,
              ...originalOnlyDelivery,
            },
          },
          uploadedAt,
          updatedAt: DEFAULT_TIMESTAMP,
        },
      });
      expect((await store.readWallpaper('timestamp-representation'))?.uploadedAt).toBe(uploadedAt);
    }
  });

  it('translates a rejected storage mutation into a permanent application outcome', async () => {
    const strictIndex = store.search.index('strict-wallpapers');
    const strict = await acquireSearchFixture({ ...store.options, wallpaperIndex: strictIndex });
    await store.client.indices.delete({ index: strictIndex });
    await store.client.indices.create({
      index: strictIndex,
      body: { mappings: { dynamic: 'strict', properties: {} } },
    });
    try {
      expect(
        await Effect.runPromise(
          strict.project.record(
            buildWallpaperPublished('rejected', {
              profileId: 'profile',
              source: 'wallpaperdb/test',
              eventId: 'rejected',
            })
          )
        )
      ).toEqual({ _tag: 'Rejected', reason: 'invalid-projection' });
    } finally {
      await strict.dispose();
    }
  });

  it('retains typed projection and catalogue failures for unavailable storage', async () => {
    const closedIndex = store.search.index('closed-wallpapers');
    const missing = await acquireSearchFixture({ ...store.options, wallpaperIndex: closedIndex });
    await store.client.indices.close({ index: closedIndex });
    try {
      expect(
        await Effect.runPromise(
          Effect.flip(
            missing.project.record(
              buildWallpaperPublished('retry', {
                profileId: 'profile',
                source: 'wallpaperdb/test',
                eventId: 'retry',
              })
            )
          )
        )
      ).toMatchObject({ _tag: 'ProjectionUnavailable' });
      expect(
        await Effect.runPromise(Effect.flip(missing.adapter.read.wallpaper('retry')))
      ).toMatchObject({ _tag: 'CatalogueUnavailable' });
    } finally {
      await missing.dispose();
    }
  });

  it('distinguishes an unavailable index from an absent catalogue record', async () => {
    const absentWallpapers = store.search.index('absent-wallpapers');
    const absentProfiles = store.search.index('absent-profiles');
    const missing = await acquireSearchFixture({
      ...store.options,
      wallpaperIndex: absentWallpapers,
      profileIndex: absentProfiles,
    });
    await store.client.indices.delete({ index: [absentWallpapers, absentProfiles] });
    try {
      expect(
        await Effect.runPromise(Effect.flip(missing.adapter.read.wallpaper('missing')))
      ).toMatchObject({ _tag: 'CatalogueUnavailable' });
      expect(
        await Effect.runPromise(Effect.flip(missing.adapter.read.profile('missing')))
      ).toMatchObject({ _tag: 'CatalogueUnavailable' });
    } finally {
      await missing.dispose();
    }
  });
});
