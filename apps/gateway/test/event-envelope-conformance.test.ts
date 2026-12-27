import { publicationEnvelopeConformance } from '@wallpaperdb/test-utils/event-contracts';
import { expect, it } from 'vitest';
import { gatewayDsl } from './dsl/index.js';
import { drivingAdapterUnitTests } from './tags.js';

it.each(publicationEnvelopeConformance())(
  '$name',
  drivingAdapterUnitTests,
  async ({ payload, metadata, accepted, expected }) => {
    const events = gatewayDsl.projection.eventDelivery();

    const result = await events.deliverBytes('wallpaper.published', payload, { headers: metadata });

    expect(result._tag === 'Completed').toBe(accepted);
    expect(events.projectedChanges).toHaveLength(accepted ? 1 : 0);
    if (expected) {
      expect(events.projectedChanges[0]?.occurrence).toMatchObject({
        source: expected.source,
        id: expected.id,
      });
    }
  }
);
