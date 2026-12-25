import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import { announced, nothing, originalOnly, published, qualified } from '../helpers/capabilities.js';
import { measuredAsset } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const later = '2026-02-01T00:00:00.000Z';

describe('Published Wallpapers and their Assets', drivenAdapterIntegrationTests, () => {
  const search = createSearchFixture();
  let fixture: Awaited<ReturnType<typeof acquireSearchFixture>>;
  let client: Client;
  beforeAll(async () => {
    await search.connect();
    fixture = await acquireSearchFixture(search.options);
    client = new Client({ node: search.options.url });
  }, searchSetupTimeout);
  afterAll(async () => {
    await client?.close();
    await fixture?.dispose();
    await search.destroy();
  });

  const record = (change: ProjectionChange) => Effect.runPromise(fixture.project.record(change));
  const wallpaper = (id: string) => Effect.runPromise(fixture.adapter.read.wallpaper(id));
  const found = async (id: string) =>
    (
      await Effect.runPromise(
        fixture.adapter.read.search({ size: 10, sortOrder: 'asc', profileId: `owner-${id}` })
      )
    ).entries.map(({ wallpaper }) => wallpaper);
  async function stored(index: string, id: string) {
    const { body } = await client.mget({ index, body: { ids: [id] } });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }
  const document = (id: string) => stored(search.options.wallpaperIndex, id);
  const assetRecord = (id: string) => stored(search.options.assetCapabilitiesIndex, `asset-${id}`);
  const capabilities = (id: string, revision = '1', delivery = originalOnly) =>
    announced(`asset-${id}`, revision, delivery);
  const terminal = (id: string, revision = '9') => announced(`asset-${id}`, revision, 'terminal');
  const expectHidden = async (id: string) => {
    expect(await wallpaper(id)).toBeNull();
    expect(await found(id)).toEqual([]);
  };

  it.each([
    ['published-first', [published('published-first'), capabilities('published-first')]],
    ['delivery-first', [capabilities('delivery-first'), published('delivery-first')]],
  ])('returns a Wallpaper once both facts arrived: %s', async (id, [first, second]) => {
    expect(await record(first)).toEqual({ _tag: 'Completed' });
    await expectHidden(id);
    expect(await record(second)).toEqual({ _tag: 'Completed' });
    const expected = {
      wallpaperId: id,
      profileId: `owner-${id}`,
      asset: {
        id: `asset-${id}`,
        capabilities: [
          {
            kind: 'original-only',
            format: 'png',
            motion: 'static',
            range: null,
            gamut: null,
            depth: null,
            alpha: 'opaque',
            coverage: [{ width: 1600, height: 900, limits: null }],
          },
        ],
      },
      uploadedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(await wallpaper(id)).toEqual(expected);
    expect(await found(id)).toEqual([expected]);
    expect(await record(first)).toEqual({ _tag: 'Ignored' });
    expect(await record(second)).toEqual({ _tag: 'Ignored' });
    expect(await wallpaper(id)).toEqual(expected);
  });

  it('returns a Wallpaper when both facts arrive together', async () => {
    const id = 'together';
    await Promise.all([record(published(id)), record(capabilities(id)), record(published(id))]);
    expect(await found(id)).toHaveLength(1);
  });

  it('names the native size and limits behind every output', async () => {
    const id = 'coverage';
    await record(published(id));
    await record(capabilities(id, '1', qualified));
    const [limits] = qualified.limits;
    expect((await wallpaper(id))?.asset?.capabilities[0]?.coverage).toEqual([
      { width: 3200, height: 1800, limits },
      { width: 1600, height: 900, limits },
    ]);
  });

  it('follows delivery in both directions and keeps the numerically highest revision', async () => {
    const id = 'revisions';
    await record(published(id));
    await record(capabilities(id, '9', nothing));
    await expectHidden(id);
    expect(await record(capabilities(id, '10', qualified))).toEqual({ _tag: 'Completed' });
    const current = await wallpaper(id);
    expect(current?.asset?.capabilities).toHaveLength(2);
    for (const older of [
      capabilities(id, '9', nothing),
      capabilities(id, '2', qualified),
      capabilities(id, '10', originalOnly),
    ])
      expect(await record(older)).toEqual({ _tag: 'Ignored' });
    expect(await wallpaper(id)).toEqual(current);
    await record(capabilities(id, '900719925474099301', originalOnly));
    await record(capabilities(id, '900719925474099300', qualified));
    expect((await wallpaper(id))?.asset?.capabilities).toHaveLength(1);
    await record(capabilities(id, '900719925474099302', nothing));
    await expectHidden(id);
  });

  it('removes an ended Wallpaper for good and forgets its contributor', async () => {
    const id = 'ended';
    const earlier = [
      published(id),
      capabilities(id, '1'),
      measuredAsset(`asset-${id}`, `source-${id}`),
      capabilities(id, '2', qualified),
      terminal(id),
    ];
    for (const change of earlier) await record(change);
    await expectHidden(id);
    const remains = await document(id);
    expect(remains).toEqual({ wallpaperId: id, deleted: true, deletedAt: expect.any(String) });
    const ended = await assetRecord(id);
    expect(ended).toEqual({
      assetId: `asset-${id}`,
      wallpaperId: id,
      terminal: true,
      revision: '9',
      deletedAt: remains?.deletedAt,
    });
    for (const change of [...earlier, published(id, later), capabilities(id, '10')])
      expect(await record(change)).toEqual({ _tag: 'Ignored' });
    await expectHidden(id);
    expect(await document(id)).toEqual(remains);
    expect(await assetRecord(id)).toEqual(ended);
  });

  it('never creates a Wallpaper whose Asset ended first', async () => {
    const id = 'ended-first';
    await record(terminal(id, '1'));
    expect(await record(published(id))).toEqual({ _tag: 'Ignored' });
    await record(measuredAsset(`asset-${id}`, `source-${id}`));
    expect(await document(id)).toBeUndefined();
    expect(JSON.stringify(await assetRecord(id))).not.toContain(`owner-${id}`);
  });

  it('does not bring back an ended Wallpaper after its own document is swept', async () => {
    const id = 'swept';
    const colors = measuredAsset(`asset-${id}`, `source-${id}`);
    for (const change of [published(id), capabilities(id), colors, terminal(id)])
      await record(change);
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    for (const change of [published(id), capabilities(id, '1'), colors])
      expect(await record(change)).toEqual({ _tag: 'Ignored' });
    expect(await document(id)).toBeUndefined();
    await expectHidden(id);
    await record(terminal(id));
    for (const change of [published(id), capabilities(id, '1'), colors])
      expect(await record(change)).toEqual({ _tag: 'Ignored' });
    expect(await document(id)).toEqual({
      wallpaperId: id,
      deleted: true,
      deletedAt: expect.any(String),
    });
    await expectHidden(id);
  });

  it('completes a removal that stopped before the Wallpaper was replaced', async () => {
    const id = 'interrupted';
    await record(published(id));
    await record(capabilities(id));
    const before = await document(id);
    await record(terminal(id));
    for (const repeated of [terminal(id), published(id)]) {
      await client.index({
        index: search.options.wallpaperIndex,
        id,
        body: before ?? {},
        refresh: true,
      });
      expect(await wallpaper(id)).not.toBeNull();
      expect(await record(repeated)).toEqual({ _tag: 'Completed' });
      expect(await document(id)).toMatchObject({ deleted: true });
    }
  });

  it('completes a publication that stopped before the Wallpaper was written', async () => {
    const id = 'unfinished';
    await record(published(id));
    await record(capabilities(id));
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    expect(await record(published(id))).toEqual({ _tag: 'Completed' });
    expect(await found(id)).toHaveLength(1);
  });

  it('keeps legacy Ingestor uploads out of the catalogue', async () => {
    const id = 'legacy-ingestor';
    await record({
      _tag: 'WallpaperUploaded',
      wallpaperId: id,
      profileId: `owner-${id}`,
      uploadedAt: '2026-01-01T00:00:00.000Z',
      occurrence: {
        source: 'wallpaperdb/ingestor',
        id: 'legacy-upload-1',
        occurredAt: '2026-01-01T00:00:00.000Z',
      },
    });
    await expectHidden(id);
  });

  it('adds the Asset facts to a wallpaper index from before them', async () => {
    const options = {
      ...search.options,
      wallpaperIndex: search.index('earlier_wallpapers'),
      assetCapabilitiesIndex: search.index('earlier_asset_capabilities'),
    };
    const { body } = await client.indices.getMapping({ index: search.options.wallpaperIndex });
    const { _source, properties } = body[search.options.wallpaperIndex].mappings;
    const { asset, deleted, deletedAt, ...earlier } = properties;
    await client.indices.create({
      index: options.wallpaperIndex,
      body: {
        settings: { 'index.mapping.total_fields.limit': 10100 },
        mappings: { _source, properties: earlier },
      },
    });
    const upgraded = await acquireSearchFixture(options);
    try {
      const mapping = await client.indices.getMapping({ index: options.wallpaperIndex });
      expect(mapping.body[options.wallpaperIndex].mappings.properties).toMatchObject({
        asset,
        deleted,
        deletedAt,
      });
    } finally {
      await upgraded.dispose();
    }
  });
});
