import { Redacted } from 'effect';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { qualified } from '../helpers/capabilities.js';
import { serveEmptyOwners } from '../helpers/empty-owners.js';
import { profile } from '../helpers/profile-tombstone-contract.js';
import { serviceCompositionTests } from '../helpers/tags.js';
import { searchSetupTimeout } from '../search-fixture.js';
import { createGatewayTester } from '../setup.js';

const token = 'gateway-backfill-token-of-more-than-32-characters';
const assetId = 'asset_picture';

describe('Gateway filling a new index with Profile pictures', serviceCompositionTests, () => {
  const tester = createGatewayTester({ app: false });
  beforeAll(() => tester.setup(), searchSetupTimeout);
  afterAll(() => tester.destroy());

  it('serves the HDR facts of a picture whose announcement expired', async () => {
    const [sdr] = qualified.capabilities;
    const capabilities = {
      ...qualified,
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
    const gateway = await createApp(
      {
        ...tester.getGatewayConfig(),
        projectionVersion: 2,
        userServiceUrl: owners.origin,
        wallpaperServiceUrl: owners.origin,
        colorExtractorServiceUrl: owners.origin,
        assetPrivateUrl: owners.origin,
        backfillServiceToken: Redacted.make(token),
      },
      { logger: false, enableOtel: false }
    );
    try {
      await expect
        .poll(async () => (await gateway.inject({ url: '/ready' })).statusCode, { timeout: 20_000 })
        .toBe(200);
      const response = await gateway.inject({
        method: 'POST',
        url: '/graphql',
        payload: {
          query: '{ profile(id: "artist") { picture { id hdr { format motion gamut } } } }',
        },
      });
      expect(response.json().data.profile.picture).toEqual({
        id: assetId,
        hdr: { format: 'AVIF', motion: 'STATIC', gamut: 'P3' },
      });
    } finally {
      await gateway.close();
      await owners.close();
    }
  });
});
