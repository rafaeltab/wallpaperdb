import { Effect } from 'effect';
import type {
  MeasuredSource,
  MeasurementRecords,
  RecordedMeasurement,
} from '../../src/capabilities/analysis/index.js';

/** In-memory records that keep the first measurement of each Source. */
export function controlledMeasurements() {
  const assets = new Map<string, Map<string, RecordedMeasurement>>();
  const keyOf = (source: MeasuredSource) =>
    JSON.stringify([source.sourceId, source.algorithmRevision]);
  const find: MeasurementRecords['find'] = (source) =>
    Effect.sync(() => assets.get(source.assetId)?.get(keyOf(source)));
  const record: MeasurementRecords['record'] = (source, measured) =>
    Effect.sync(() => {
      const kept = assets.get(source.assetId) ?? new Map<string, RecordedMeasurement>();
      assets.set(source.assetId, kept);
      const first = kept.get(keyOf(source)) ?? { ...measured, revision: kept.size + 1 };
      kept.set(keyOf(source), first);
      return first;
    });
  return { find, record };
}
