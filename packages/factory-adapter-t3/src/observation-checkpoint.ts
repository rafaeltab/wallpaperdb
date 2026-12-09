import { z } from 'zod';
import type { ObservationCheckpoint } from '@wallpaperdb/factory-capabilities/observe';
import { entity, type Projection, type Shell } from './observed-model.js';
import { T3AdapterError } from './errors.js';

const collections = [
  'runs',
  'attempts',
  'runtimeRequests',
  'providerThreads',
  'messages',
  'turnItems',
] as const;
export function decodeObservation(checkpoint: ObservationCheckpoint): unknown {
  const value: unknown = JSON.parse(checkpoint.value);
  const header = z
    .object({
      format: z.enum(['list-1', 'projection-1']),
      thread: entity.optional(),
      count: z.number().int().nonnegative(),
    })
    .safeParse(value);
  if (!header.success) return value;
  const entities = checkpoint.entities ?? [];
  if (entities.length !== header.data.count)
    throw new T3AdapterError({ message: 'Incomplete retained T3 entity set' });
  if (header.data.format === 'list-1') return entities.map((item) => JSON.parse(item.value));
  const arrays = new Map<string, unknown[]>(collections.map((key) => [key, []]));
  for (const item of entities) {
    const [collection] = z.tuple([z.string(), z.string()]).parse(JSON.parse(item.id));
    const values = arrays.get(collection);
    if (!values) throw new T3AdapterError({ message: 'Unknown retained T3 collection' });
    values.push(JSON.parse(item.value));
  }
  return { thread: header.data.thread, ...Object.fromEntries(arrays) };
}

/** Encode opaque entity deltas; unchanged history does not reach SQLite again. */
export function observationEncoding() {
  let previous: Map<string, unknown> | undefined;
  return (value: Projection | Shell[]) => {
    const next = new Map<string, unknown>();
    let header: { format: 'list-1' | 'projection-1'; thread?: Projection['thread'] };
    if (Array.isArray(value)) {
      header = { format: 'list-1' };
      for (const row of value) next.set(row.id, row);
    } else {
      header = { format: 'projection-1', thread: value.thread };
      for (const collection of collections)
        for (const row of value[collection]) next.set(JSON.stringify([collection, row.id]), row);
    }
    const entities: { id: string; value: string | null }[] = [];
    for (const [id, row] of next)
      if (previous?.get(id) !== row) entities.push({ id, value: JSON.stringify(row) });
    for (const id of previous?.keys() ?? []) if (!next.has(id)) entities.push({ id, value: null });
    return {
      value: JSON.stringify({ ...header, count: next.size }),
      entities,
      replaceEntities: previous === undefined,
      committed: () => {
        previous = next;
      },
    };
  };
}
