import { Effect, Layer } from 'effect';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  canonicalJson,
  MaterializedBytes,
  PictureCrop,
  processingSupport,
  RenditionProcessor,
  SourceFailure,
  type SourceBytesPort,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type RenditionProcessorPort,
  isMaterializedId,
  type MaterializedBytesPort,
  type MaterializedRecordsPort,
  type MaterializedRendition,
  type ProcessingSupport,
  type RenditionQualification,
  type SourceInspection,
  type SourceState,
  type SourceStorePort,
} from '../../src/capabilities/sources/index.js';

type Change = ReturnType<Parameters<SourceStorePort['transact']>[2]>;

const defaultSupport = processingSupport(false);

export const unusedRenditionProcessorLayer = Layer.succeed(RenditionProcessor, {
  outputKey: () => 'unused',
  qualification: defaultSupport,
  process: () => Effect.die('unused'),
  forAsset: () => Effect.die('unused'),
});

export const unusedMaterializedBytesLayer = Layer.succeed(MaterializedBytes, {
  put: () => Effect.die('unused'),
  reclaim: () => Effect.die('unused'),
  read: () => Effect.die('unused'),
});

export const unusedPictureCropLayer = Layer.succeed(PictureCrop, {
  supports: () => false,
  crop: () => Effect.die('unused'),
});

export const unusedSourcePortsLayer = Layer.merge(
  unusedRenditionProcessorLayer,
  unusedPictureCropLayer
);

export const unusedSourceBytes = (
  read: SourceBytesPort['read'] = () => Effect.die('unused')
): SourceBytesPort => ({
  put: () => Effect.die('unused'),
  readCandidate: () => Effect.die('unused'),
  prepare: () => Effect.die('unused'),
  read,
});

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** In-memory conditional stored bytes whose reads verify length and digest like the adapter. */
export function controlledMaterializedBytes(
  objects: Map<string, Uint8Array> = new Map(),
  onRead: (materializedId: string) => void = () => undefined
): MaterializedBytesPort & { readonly objects: Map<string, Uint8Array> } {
  const key = (assetId: string, materializedId: string) => `${assetId}/${materializedId}`;
  const fenced = new Set<string>();
  const fail = (operation: string, cause: string) =>
    Effect.fail(new SourceFailure({ operation, cause }));
  return {
    objects,
    put: (assetId, materializedId, bytes, digest) =>
      Effect.suspend(() => {
        if (!isMaterializedId(materializedId) || sha256(bytes) !== digest)
          return fail('put-materialized', 'invalid');
        if (fenced.has(key(assetId, materializedId))) return fail('put-materialized', 'reclaimed');
        const prior = objects.get(key(assetId, materializedId));
        if (prior && sha256(prior) !== digest) return fail('put-materialized', 'conflict');
        objects.set(key(assetId, materializedId), bytes);
        return Effect.void;
      }),
    reclaim: (assetId, materializedId) =>
      Effect.sync(() => {
        fenced.add(key(assetId, materializedId));
        objects.delete(key(assetId, materializedId));
      }),
    read: (assetId, materialized) =>
      Effect.suspend(() => {
        onRead(materialized.materializedId);
        const bytes = objects.get(key(assetId, materialized.materializedId));
        if (!bytes) return fail('read-materialized', 'missing');
        if (
          bytes.byteLength !== materialized.facts.byteLength ||
          sha256(bytes) !== materialized.facts.digest
        )
          return fail('read-materialized', 'unsuitable');
        return Effect.succeed({
          bytes: (async function* () {
            yield bytes;
          })(),
          close: () => Effect.void,
          closed: Effect.void,
        });
      }),
  };
}

export function controlledRenditionProcessor(
  options: {
    readonly revision?: string;
    /** Whether equal jobs repeat their bytes, as they do by default. */
    readonly repeats?: boolean;
    readonly support?: ProcessingSupport;
    readonly qualification?: RenditionQualification;
    readonly onJob?: (job: RenditionProcessingJob) => void;
    readonly onProcess?: (
      job: RenditionProcessingJob
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
    readonly onClose?: (key: string) => void;
    /** Sees each `forAsset` scope open and close. */
    readonly onAsset?: (event: 'open' | 'close', assetId: string) => void;
  } = {}
): RenditionProcessorPort {
  const support = options.qualification ? undefined : (options.support ?? defaultSupport);
  const qualification = options.qualification ?? support ?? defaultSupport;
  const port: RenditionProcessorPort = {
    outputKey: (job) =>
      options.repeats === false || (job.format === 'avif' && job.motion === 'animated')
        ? undefined
        : sha256(new TextEncoder().encode(canonicalJson([options.revision ?? 'processor-1', job]))),
    qualification,
    forAsset: (assetId) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          options.onAsset?.('open', assetId);
          return port.process;
        }),
        () => Effect.sync(() => options.onAsset?.('close', assetId))
      ),
    process: (job) => {
      options.onJob?.(job);
      if (support && !support.classifyJob(job))
        return Effect.fail(new SourceFailure({ operation: 'unsupported-path', cause: job.path }));
      if (options.onProcess) return options.onProcess(job);
      const payload = new TextEncoder().encode(
        `resized:${job.sourceId}:${job.width}x${job.height}`
      );
      const digest = sha256(payload);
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
  return port;
}

export function controlledSources(
  initial: SourceState,
  active: () => string = () => 'revision-1',
  committed: (change: Change) => Effect.Effect<void, SourceFailure> = () => Effect.void
) {
  const {
    inspections: initialInspections,
    materialized: initialMaterialized,
    ...persisted
  } = structuredClone(initial);
  let state: SourceState = persisted;
  const inspections = new Map<string, SourceInspection>(Object.entries(initialInspections ?? {}));
  const materialized = new Map<string, MaterializedRendition>(
    (initialMaterialized ?? []).map((item) => [item.materializedId, item])
  );
  const activeSource = (sourceId: string, digest: string) =>
    state.sources.some((item) => item.sourceId === sourceId && item.facts.digest === digest);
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
        if (view && selection?.includeMaterialized)
          view = {
            ...view,
            materialized: [...materialized.values()]
              .filter((item) => activeSource(item.sourceId, item.sourceDigest))
              .map((item) => structuredClone(item)),
          };
        const changed = change(view);
        if (changed.state) {
          const {
            inspections: _stripped,
            materialized: _hydrated,
            ...next
          } = structuredClone(changed.state);
          state = next;
        }
        return committed(changed).pipe(Effect.as(changed.result));
      }),
  };
  const records: MaterializedRecordsPort = {
    record: (id, rendition) =>
      Effect.sync(() => {
        if (!isMaterializedId(rendition.materializedId)) return 'invalid';
        if (id !== state.asset.id || !activeSource(rendition.sourceId, rendition.sourceDigest))
          return 'unavailable';
        const prior = materialized.get(rendition.materializedId);
        if (prior) return isDeepStrictEqual(prior, rendition) ? 'replayed' : 'conflict';
        materialized.set(rendition.materializedId, structuredClone(rendition));
        return 'recorded';
      }),
  };
  return {
    port,
    records,
    /** Removes recorded outputs, as the materialization store's retirement does. */
    retire: (assetId: string, ids: readonly string[]) =>
      assetId !== state.asset.id
        ? []
        : ids.flatMap((id) => {
            const item = materialized.get(id);
            if (!item) return [];
            materialized.delete(id);
            return [{ sourceId: item.sourceId, materializedId: id }];
          }),
    /** Identities of the recorded outputs delivery may use. */
    get recorded() {
      return [...materialized.keys()].sort();
    },
    get state() {
      return structuredClone(state);
    },
  };
}
