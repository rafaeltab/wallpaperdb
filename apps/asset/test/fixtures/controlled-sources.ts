import { Effect, Layer } from 'effect';
import {
  defaultRenditionQualification,
  qualifiedJobDepthBits,
  RenditionProcessor,
  SourceFailure,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type RenditionProcessorPort,
  type RenditionQualification,
  type SourceInspection,
  type SourceState,
  type SourceStorePort,
} from '../../src/capabilities/sources/index.js';

type Change = ReturnType<Parameters<SourceStorePort['transact']>[2]>;

export const unusedRenditionProcessorLayer = Layer.succeed(RenditionProcessor, {
  qualification: defaultRenditionQualification,
  process: () => Effect.die('unused'),
});

export function controlledRenditionProcessor(
  options: {
    readonly qualification?: RenditionQualification;
    readonly onJob?: (job: RenditionProcessingJob) => void;
    readonly onProcess?: (
      job: RenditionProcessingJob
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
    readonly onClose?: (key: string) => void;
  } = {}
): RenditionProcessorPort {
  const qualification = options.qualification ?? defaultRenditionQualification;
  return {
    qualification,
    process: (job) => {
      options.onJob?.(job);
      if (qualification === defaultRenditionQualification && !qualifiedJobDepthBits(job))
        return Effect.fail(new SourceFailure({ operation: 'unsupported-path', cause: job.path }));
      if (options.onProcess) return options.onProcess(job);
      const payload = new TextEncoder().encode(
        `resized:${job.sourceId}:${job.width}x${job.height}`
      );
      const digest = `${job.width}x${job.height}`.padEnd(64, 'a');
      return Effect.succeed({
        kind: 'processed',
        facts: {
          width: job.width,
          height: job.height,
          format: job.format,
          mimeType: job.mimeType,
          byteLength: payload.byteLength,
          digest,
          motion: job.motion,
          range: job.range,
          gamut: job.gamut,
          depth: job.depth,
          alpha: job.alpha,
          orientation: 1,
          ...(job.motion === 'animated' && job.sourceFacts.animation
            ? { animation: job.sourceFacts.animation }
            : {}),
        },
        bytes: (async function* () {
          yield payload;
        })(),
        closed: Effect.void,
        close: () =>
          Effect.sync(() => {
            options.onClose?.(`${job.sourceId}:${job.width}x${job.height}`);
          }),
      });
    },
  };
}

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
    get state() {
      return structuredClone(state);
    },
  };
}
