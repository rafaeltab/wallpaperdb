import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { qualifiedDelivery } from '../dsl/domain/assets.js';
import { buildVersionedProfile as profile } from '../dsl/domain/catalogue.js';
import { gatewayDsl } from '../dsl/gateway.js';
import { openSearchDsl } from '../dsl/opensearch.js';
import { serveEmptyOwners } from '../dsl/protocols/owner-applications.js';
import { serviceCompositionTests } from '../tags.js';

const assetId = 'asset_picture';

describe('Gateway filling a new index with Profile pictures', serviceCompositionTests, () => {
  const stack = gatewayDsl.withRealAdapters({ app: false });
  beforeAll(() => stack.setup(), openSearchDsl.setupTimeout);
  afterAll(() => stack.destroy());

  it('serves the HDR facts of a picture whose announcement expired', async () => {
    const [sdr] = qualifiedDelivery.capabilities;
    const capabilities = {
      ...qualifiedDelivery,
      capabilities: [
        { ...sdr, format: 'avif', range: 'hdr', gamut: 'p3', depth: { kind: 'single', bits: 10 } },
      ],
      assetId,
      revision: '2',
      terminal: false,
    };
    const announcedAt = '2026-01-01T00:00:00.000Z';
    const owners = await serveEmptyOwners({
      profiles: [
        {
          id: 'artist',
          revision: 1,
          snapshot: { ...profile('artist', 1), pictureAssetId: assetId },
        },
      ],
      'asset-capabilities': [
        { id: assetId, revision: '2', snapshot: { announcedAt, capabilities } },
      ],
    });
    const gateway = await stack.startGateway({
      ...stack.getGatewayConfig(),
      projectionVersion: 2,
      userServiceUrl: owners.origin,
      wallpaperServiceUrl: owners.origin,
      colorExtractorServiceUrl: owners.origin,
      assetPrivateUrl: owners.origin,
      backfillServiceToken: Redacted.make(gatewayDsl.backfillToken),
    });
    try {
      await gateway.expectEventuallyReady(20_000);
      const response = await gateway.query(
        '{ profile(id: "artist") { picture { id hdr { format motion gamut } } } }'
      );
      expect(response.body.data.profile.picture).toEqual({
        id: assetId,
        hdr: { format: 'AVIF', motion: 'STATIC', gamut: 'P3' },
      });
    } finally {
      await gateway.close();
      await owners.close();
    }
  });
});
