import { COLOR_ANCHORS_SHA256, COLOR_REFERENCE_COMMIT } from '@wallpaperdb/events';
import type { ProjectionChange } from '../../src/capabilities/projection/index.js';
import reference from './color-reference.js';

export const colorFixture = reference.cases[0];

/** Measurement published for an Asset's first Default Source. */
export function measuredAsset(
  assetId: string,
  sourceId: string,
  occurredAt = '2026-01-01T00:00:00.000Z',
  name = 'red',
  revision = 1
): Extract<ProjectionChange, { _tag: 'AssetColorsMeasured' }> {
  const fixture = reference.cases.find((value) => value.name === name);
  if (!fixture) throw new Error('Unknown color fixture');
  return {
    _tag: 'AssetColorsMeasured',
    assetId,
    sourceId,
    revision,
    occurrence: {
      source: 'https://wallpaperdb/color-extractor',
      id: `${assetId}-${name}-${occurredAt}`,
      occurredAt,
    },
    descriptor: fixture.descriptor,
    provenance: {
      referenceCommit: COLOR_REFERENCE_COMMIT,
      anchorsSha256: COLOR_ANCHORS_SHA256,
      originalSha256: 'a'.repeat(64),
    },
  };
}
