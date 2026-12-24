import { Effect } from 'effect';
import type { MeasuredSource, MeasurementRecords } from '../../src/capabilities/analysis/index.js';
import type { MeasuredImage } from '../../src/capabilities/extraction/index.js';

/** In-memory records that keep the first measurement of each Source. */
export function controlledMeasurements() {
  const kept = new Map<string, MeasuredImage>();
  const keyOf = (source: MeasuredSource) =>
    JSON.stringify([source.assetId, source.sourceId, source.algorithmRevision]);
  const find: MeasurementRecords['find'] = (source) => Effect.sync(() => kept.get(keyOf(source)));
  const record: MeasurementRecords['record'] = (source, measured) =>
    Effect.sync(() => {
      const first = kept.get(keyOf(source)) ?? measured;
      kept.set(keyOf(source), first);
      return first;
    });
  return { find, record };
}
