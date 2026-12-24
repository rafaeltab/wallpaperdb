import { Client } from '@opensearch-project/opensearch';
import { Effect } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import prototype from '../helpers/color-reference.js';
import { measuredAsset, measuredColors } from '../helpers/colors.js';
import { drivenAdapterIntegrationTests } from '../helpers/tags.js';
import {
  acquireSearchFixture,
  createSearchFixture,
  searchSetupTimeout,
} from '../search-fixture.js';

const time = '2026-01-01T00:00:00.000Z';
const later = '2026-02-01T00:00:00.000Z';

describe('Asset color projection', drivenAdapterIntegrationTests, () => {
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
  const reference = (id: string): ProjectionChange => ({
    _tag: 'WallpaperPublished',
    wallpaperId: id,
    assetId: `asset-${id}`,
    sourceId: `source-${id}`,
    occurrence: {
      source: 'https://wallpaperdb/wallpaper',
      id: `published-${id}`,
      occurredAt: time,
    },
  });
  const uploaded = (id: string): ProjectionChange => ({
    _tag: 'WallpaperUploaded',
    wallpaperId: id,
    profileId: 'owner',
    uploadedAt: time,
    occurrence: { source: 'wallpaperdb/ingestor', id: `upload-${id}`, occurredAt: time },
  });
  const colors = (id: string, name = 'red', occurredAt = time, sourceId = `source-${id}`) =>
    measuredAsset(`asset-${id}`, sourceId, occurredAt, name);
  async function stored(id: string) {
    const { body } = await client.mget({
      index: search.options.wallpaperIndex,
      body: { ids: [id] },
    });
    return (body.docs[0] as { _source?: Record<string, unknown> })._source;
  }
  const snapshot = (id: string, name = 'red') => ({
    colorReady: 'linked-3-linear-10-v1',
    colorSnapshot: {
      descriptor: colors(id, name).descriptor,
      provenance: colors(id, name).provenance,
      original: { owner: 'asset', assetId: `asset-${id}`, sourceId: `source-${id}` },
    },
  });

  it.each([
    ['colors-first', [colors('colors-first'), reference('colors-first')]],
    ['reference-first', [reference('reference-first'), colors('reference-first')]],
  ])('joins one Wallpaper with its colors when they arrive %s', async (id, [first, second]) => {
    expect(await record(first)).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toBeUndefined();
    expect(await record(second)).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toMatchObject(snapshot(id));
    expect(await record(first)).toEqual({ _tag: 'Ignored' });
    expect(await record(second)).toEqual({ _tag: 'Ignored' });
  });

  it('joins once when both halves arrive together', async () => {
    const id = 'together';
    await Promise.all([record(reference(id)), record(colors(id)), record(colors(id))]);
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('never joins colors of another Source of the same Asset', async () => {
    const id = 'another-source';
    await record(reference(id));
    await record(colors(id, 'dark-red', time, 'source-replacement'));
    expect(await stored(id)).toBeUndefined();
    await record(colors(id));
    await record(colors(id, 'dark-red', later, 'source-replacement'));
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('keeps the first Default colors through later measurements of any origin', async () => {
    const id = 'final';
    await record(reference(id));
    await record(colors(id));
    expect(await record(colors(id, 'dark-red', later))).toEqual({ _tag: 'Ignored' });
    expect(await record(measuredColors(id, later, 'dark-red'))).toEqual({ _tag: 'Ignored' });
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('completes a join that stopped before the Wallpaper was written', async () => {
    const id = 'interrupted';
    await record(reference(id));
    await record(colors(id));
    await client.delete({ index: search.options.wallpaperIndex, id, refresh: true });
    expect(await record(colors(id))).toEqual({ _tag: 'Completed' });
    expect(await stored(id)).toMatchObject(snapshot(id));
  });

  it('keeps a Wallpaper hidden until it is otherwise eligible, then ranks it by its colors', async () => {
    const id = 'hidden';
    await record(reference(id));
    await record(colors(id));
    expect(await Effect.runPromise(fixture.adapter.read.wallpaper(id))).toBeNull();
    await record(uploaded(id));
    expect(await Effect.runPromise(fixture.adapter.read.wallpaper(id))).toMatchObject({
      wallpaperId: id,
      profileId: 'owner',
    });
    const darker = 'hidden-darker';
    await record(reference(darker));
    await record(colors(darker, 'dark-red'));
    await record(uploaded(darker));
    const [red, darkRed] = ['red', 'dark-red'].map(
      (name) => prototype.cases.find((value) => value.name === name)?.utilities ?? {}
    );
    const key = Object.keys(red).find((name) => red[name] > darkRed[name] && darkRed[name] > 0);
    if (!key) throw new Error('Expected a utility that ranks red first');
    const { entries } = await Effect.runPromise(
      fixture.adapter.read.search({
        size: 10,
        sortOrder: 'desc',
        profileId: 'owner',
        color: { targetCount: 1, utilities: [{ key, multiplicity: 1 }] },
      })
    );
    expect(entries.map(({ wallpaper }) => wallpaper.wallpaperId)).toEqual([id, darker]);
  });
});
