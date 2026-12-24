import type { AssetCapabilities } from '@wallpaperdb/events';
import { AckPolicy } from 'nats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { nothing, originalOnly } from '../helpers/capabilities.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const time = '2026-09-15T12:00:00.000Z';
const durable = 'gateway-wallpaper-published-v1';

describe('Catalogue rebuild', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  const apps: Array<Awaited<ReturnType<typeof createApp>>> = [];
  beforeAll(async () => {
    await tester.setup();
  }, searchSetupTimeout);
  afterAll(async () => {
    await Promise.all(apps.map((app) => app.close()));
    await tester.destroy();
  });

  async function publish(source: string, type: string, id: string, data: object) {
    await (await tester.nats.getJsClient()).publish(
      type,
      JSON.stringify({
        specversion: '1.0',
        source: `https://wallpaperdb/${source}`,
        id,
        type,
        time,
        datacontenttype: 'application/json',
        data,
      })
    );
  }
  const publishWallpaper = (name: string) =>
    publish('wallpaper', 'wallpaper.published', `published-${name}`, {
      wallpaperId: `wlpr_${name}`,
      contributorId: `user_${name}`,
      assetId: `asset_${name}`,
      firstSourceId: `source_${name}`,
      initialAnalysisSourceId: `source_${name}`,
    });
  const announce = (name: string, revision: string, terminal = false) =>
    publish('asset', 'asset.capabilities', `announced-${name}-${revision}`, {
      assetId: `asset_${name}`,
      revision,
      terminal,
      ...(terminal ? nothing : originalOnly),
    } satisfies AssetCapabilities);

  async function start(generation: string) {
    const app = await createApp(
      {
        ...tester.getGatewayConfig(),
        opensearchIndex: tester.search.index(`${generation}_wallpapers`),
        opensearchProfileIndex: tester.search.index(`${generation}_profiles`),
        opensearchAssetColorsIndex: tester.search.index(`${generation}_colors`),
        opensearchAssetCapabilitiesIndex: tester.search.index(`${generation}_capabilities`),
      },
      { logger: false, enableOtel: false }
    );
    apps.push(app);
    return app;
  }
  async function visible(app: (typeof apps)[number], filter = '') {
    const response = await app.inject({
      method: 'POST',
      url: '/graphql',
      payload: {
        query: `{searchWallpapers(filter:{${filter}},first:10){edges{node{wallpaperId}}}}`,
      },
    });
    return response.json().data.searchWallpapers.edges.map((edge: { node: object }) => edge.node);
  }
  async function manager() {
    return (await tester.nats.getConnection()).jetstreamManager();
  }
  async function consumers() {
    const jetstream = await manager();
    const infos = await Promise.all(
      ['WALLPAPER', 'ASSET', 'PROFILE'].map((stream) => jetstream.consumers.list(stream).next())
    );
    return infos.flat();
  }
  async function drained() {
    await expect
      .poll(
        async () =>
          (await consumers()).reduce(
            (sum, info) => sum + info.num_pending + info.num_ack_pending,
            0
          ),
        { timeout: 20000, interval: 50 }
      )
      .toBe(0);
  }

  it('restores publications that an earlier version consumed, with their filters, and keeps ended Assets out', async () => {
    await publishWallpaper('kept');
    await publishWallpaper('ended');
    // Before Gateway served published Wallpapers, it consumed both only for their colors.
    const jetstream = await manager();
    await jetstream.consumers.add('WALLPAPER', {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      filter_subject: 'wallpaper.published',
    });
    const consumer = await (await tester.nats.getJsClient()).consumers.get('WALLPAPER', durable);
    for await (const message of await consumer.fetch({ max_messages: 2, expires: 5000 }))
      message.ack();
    await announce('kept', '1');
    await announce('ended', '1');
    await announce('ended', '2', true);

    const upgraded = await start('upgraded');
    await drained();
    expect(await visible(upgraded)).toEqual([]);

    await upgraded.close();
    for (const { stream_name, name } of await consumers())
      await jetstream.consumers.delete(stream_name, name);
    const rebuilt = await start('rebuilt');
    await drained();
    const kept = [{ wallpaperId: 'wlpr_kept' }];
    expect(await visible(rebuilt)).toEqual(kept);
    expect(await visible(rebuilt, 'rendition:{format:PNG,coverage:{minWidth:1600}}')).toEqual(kept);
    expect(await visible(rebuilt, 'rendition:{format:PNG,range:SDR}')).toEqual([]);
  });
});
