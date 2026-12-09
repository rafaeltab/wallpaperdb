import { Effect } from 'effect';
import type { ObservationCheckpoints } from '@wallpaperdb/factory-capabilities/observe';

interface StoredStream {
  revision: number;
  sequence: number;
  value: string;
  entities: Map<string, string>;
}

const stores = new Map<string, Map<string, StoredStream>>();

export function controlledObservationCheckpoints(key?: string): ObservationCheckpoints {
  const streams = key
    ? (stores.get(key) ??
      (() => {
        const created = new Map<string, StoredStream>();
        stores.set(key, created);
        return created;
      })())
    : new Map<string, StoredStream>();

  return {
    read: (stream) =>
      Effect.sync(() => {
        const row = streams.get(stream);
        if (!row) return null;
        const entities = [...row.entities.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([id, value]) => ({ id, value }));
        return {
          revision: row.revision,
          sequence: row.sequence,
          value: row.value,
          ...(entities.length ? { entities } : {}),
        };
      }),
    publish: (stream, expectedRevision, checkpoint) =>
      Effect.sync(() => {
        const current = streams.get(stream);
        if (expectedRevision === 0) {
          if (current) return false;
          const entities = new Map<string, string>();
          for (const entity of checkpoint.entities ?? []) {
            if (entity.value !== null) entities.set(entity.id, entity.value);
          }
          streams.set(stream, {
            revision: 1,
            sequence: checkpoint.sequence,
            value: checkpoint.value,
            entities,
          });
          return true;
        }
        if (
          !current ||
          current.revision !== expectedRevision ||
          current.sequence > checkpoint.sequence
        )
          return false;
        const entities = checkpoint.replaceEntities
          ? new Map<string, string>()
          : new Map(current.entities);
        for (const entity of checkpoint.entities ?? []) {
          if (entity.value === null) entities.delete(entity.id);
          else entities.set(entity.id, entity.value);
        }
        streams.set(stream, {
          revision: expectedRevision + 1,
          sequence: checkpoint.sequence,
          value: checkpoint.value,
          entities,
        });
        return true;
      }),
  };
}
