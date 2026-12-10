import { Effect, Layer } from 'effect';
import {
  RenditionProcessor,
  SourceFailure,
  type SourceInspection,
  type SourceState,
  type SourceStorePort,
} from '../../src/capabilities/sources/index.js';

type Change = ReturnType<Parameters<SourceStorePort['transact']>[2]>;

export const unusedRenditionProcessorLayer = Layer.succeed(RenditionProcessor, {
  resize: () => Effect.die('unused'),
});

export function controlledSources(
  initial: SourceState,
  active: () => string = () => 'revision-1',
  committed: (change: Change) => Effect.Effect<void, SourceFailure> = () => Effect.void
) {
  const { inspections: initialInspections, ...persisted } = structuredClone(initial);
  let state: SourceState = persisted;
  const inspections = new Map<string, SourceInspection>(Object.entries(initialInspections ?? {}));
  const port: SourceStorePort = {
    releaseRead: () => Effect.void,
    transact: (id, revision, change, selection) =>
      Effect.suspend(() => {
        if (revision !== null && revision !== active())
          return Effect.fail(new SourceFailure({ operation: 'inactive-policy', cause: null }));
        let view: SourceState | null = id === state.asset.id ? structuredClone(state) : null;
        if (view && selection?.includeInspections) {
          view = {
            ...view,
            inspections: Object.fromEntries(
              view.sources.map((source) => [
                source.sourceId,
                structuredClone(
                  inspections.get(source.sourceId) ?? { status: 'pending', facts: null }
                ),
              ])
            ),
          };
        }
        const changed = change(view);
        if (changed.state) {
          const { inspections: _stripped, ...next } = structuredClone(changed.state);
          state = next;
        }
        return committed(changed).pipe(Effect.as(changed.result));
      }),
  };
  return {
    port,
    setInspection: (sourceId: string, inspection: SourceInspection) => {
      inspections.set(sourceId, structuredClone(inspection));
    },
    get state() {
      return structuredClone(state);
    },
  };
}
