import { AckPolicy } from 'nats';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gatewayDsl } from '../dsl/index.js';
import { serviceCompositionTests } from '../tags.js';

const durable = 'gateway-wallpaper-published-v1';

describe('Catalogue rebuild', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealStack({ app: false });
  beforeAll(() => stack.setup(), gatewayDsl.openSearch.setupTimeout);
  afterAll(() => stack.destroy());

  const publishWallpaper = (name: string) =>
    stack.publishWallpaper({
      wallpaperId: `wlpr_${name}`,
      profileId: `user_${name}`,
      assetId: `asset_${name}`,
      sourceId: `source_${name}`,
      eventId: `published-${name}`,
    });

  const announce = (name: string, revision: string, terminal = false) =>
    stack.publishCapabilities({
      assetId: `asset_${name}`,
      revision,
      terminal,
      eventId: `announced-${name}-${revision}`,
    });

  it('restores publications that an earlier version consumed, with their filters, and keeps ended Assets out', async () => {
    await publishWallpaper('kept');
    await publishWallpaper('ended');

    // Before Gateway served published Wallpapers, it consumed both only for their colors.
    const jetstream = await (await stack.nats.getConnection()).jetstreamManager();
    await jetstream.consumers.add('WALLPAPER', {
      durable_name: durable,
      ack_policy: AckPolicy.Explicit,
      filter_subject: 'wallpaper.published',
    });
    const consumer = await (await stack.nats.getJsClient()).consumers.get('WALLPAPER', durable);
    for await (const message of await consumer.fetch({ max_messages: 2, expires: 5000 })) {
      message.ack();
    }
    await announce('kept', '1');
    await announce('ended', '1');
    await announce('ended', '2', true);

    const upgraded = await stack.startGateway(stack.versionConfig(1, 'upgraded'));
    await stack.waitForStreamsDrained();
    expect(await upgraded.visibleWallpapers()).toEqual([]);

    await upgraded.close();
    const infos = await Promise.all(
      ['WALLPAPER', 'ASSET', 'PROFILE'].map((stream) => jetstream.consumers.list(stream).next())
    );
    for (const { stream_name, name } of infos.flat()) {
      await jetstream.consumers.delete(stream_name, name);
    }

    const rebuilt = await stack.startGateway(stack.versionConfig(1, 'rebuilt'));
    await stack.waitForStreamsDrained();
    expect((await rebuilt.visibleWallpapers()).map(({ wallpaperId }) => wallpaperId)).toEqual([
      'wlpr_kept',
    ]);
    expect(
      (
        await rebuilt.visibleWallpapers({
          rendition: { format: 'png', coverage: { minWidth: 1600 } },
        })
      ).map(({ wallpaperId }) => wallpaperId)
    ).toEqual(['wlpr_kept']);
    expect(await rebuilt.visibleWallpapers({ rendition: { format: 'png', range: 'sdr' } })).toEqual(
      []
    );
  });
});
