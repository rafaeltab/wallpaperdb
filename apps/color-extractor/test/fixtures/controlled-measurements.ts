import { Effect } from 'effect';
import type {
  MeasuredSource,
  MeasurementRecords,
  RecordedMeasurement,
} from '../../src/capabilities/analysis/index.js';
import { colorAlgorithmRevision } from '../../src/capabilities/extraction/index.js';

/** In-memory records that keep the first measurement of each Source. */
export function controlledMeasurements() {
  const assets = new Map<string, Map<string, RecordedMeasurement>>();
  const deleted = new Map<string, Date>();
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
  const forget: MeasurementRecords['forget'] = (assetIds, now) =>
    Effect.sync(() => {
      for (const id of assetIds) if (!deleted.has(id)) deleted.set(id, now);
      return assetIds.filter((id) => assets.delete(id)).length;
    });
  const removeDeletionsUntil: MeasurementRecords['removeDeletionsUntil'] = (until) =>
    Effect.sync(() => {
      const old = [...deleted].filter(([, deletedAt]) => deletedAt <= until);
      for (const [id] of old) deleted.delete(id);
      return old.length;
    });
  const newest: MeasurementRecords['newest'] = ({ after, limit }) =>
    Effect.sync(() =>
      [...assets]
        .filter(([assetId]) => after === undefined || assetId > after)
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .flatMap(([assetId, kept]) => {
          const current = [...kept].filter(
            ([key]) => JSON.parse(key)[1] === colorAlgorithmRevision
          );
          const last = current.at(-1);
          if (!last) return [];
          const [key, measurement] = last;
          const [sourceId] = JSON.parse(key);
          return [{ ...measurement, assetId, sourceId, measuredAt: '2026-12-24T10:00:00.000Z' }];
        })
        .slice(0, limit)
    );
  return {
    find,
    record,
    forget,
    removeDeletionsUntil,
    assets: () => Effect.sync(() => [...assets.keys()]),
    newest,
  };
}
