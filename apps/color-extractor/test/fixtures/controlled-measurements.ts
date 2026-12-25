import { Effect } from 'effect';
import type {
  MeasuredSource,
  MeasurementRecords,
  RecordedMeasurement,
} from '../../src/capabilities/analysis/index.js';

/** In-memory records that keep the first measurement of each Source. */
export function controlledMeasurements() {
  const assets = new Map<string, Map<string, RecordedMeasurement>>();
  const deleted = new Set<string>();
  const keyOf = (source: MeasuredSource) =>
    JSON.stringify([source.sourceId, source.algorithmRevision]);
  const find: MeasurementRecords['find'] = (source) =>
    Effect.sync(() =>
      deleted.has(source.assetId) ? 'deleted' : assets.get(source.assetId)?.get(keyOf(source))
    );
  const record: MeasurementRecords['record'] = (source, measured) =>
    Effect.sync(() => {
      if (deleted.has(source.assetId)) return 'deleted';
      const kept = assets.get(source.assetId) ?? new Map<string, RecordedMeasurement>();
      assets.set(source.assetId, kept);
      const first = kept.get(keyOf(source)) ?? { ...measured, revision: kept.size + 1 };
      kept.set(keyOf(source), first);
      return first;
    });
  const forget: MeasurementRecords['forget'] = (assetIds) =>
    Effect.sync(() => {
      for (const id of assetIds) deleted.add(id);
      return assetIds.filter((id) => assets.delete(id)).length;
    });
  const newest: MeasurementRecords['newest'] = ({ after, limit }) =>
    Effect.sync(() =>
      [...assets]
        .filter(([assetId]) => after === undefined || assetId > after)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .slice(0, limit)
        .flatMap(([assetId, kept]) => {
          const last = [...kept].at(-1);
          if (!last) return [];
          const [key, measurement] = last;
          const [sourceId] = JSON.parse(key);
          return [{ ...measurement, assetId, sourceId, measuredAt: '2026-12-24T10:00:00.000Z' }];
        })
    );
  return { find, record, forget, assets: () => Effect.sync(() => [...assets.keys()]), newest };
}
