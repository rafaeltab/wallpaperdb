/** A Sources capability over controlled ports, for delivery from Materialized renditions. */
import { Effect, Layer, ManagedRuntime } from 'effect';
import {
  MandatoryInspection,
  MaterializedBytes,
  RenditionProcessor,
  SourceBytes,
  type SourceFailure,
  SourceStore,
  Sources,
  initialSourcePolicies,
  normalizeRenditionRequest,
  sourcesLayer,
  type AcceptedSource,
  type MaterializedRendition,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type RenditionRead,
  type ReuseQualityGate,
  type SourceInspection,
  type SourceState,
} from '../../src/capabilities/sources/index.js';
import {
  controlledMaterializedBytes,
  controlledRenditionProcessor,
  controlledSources,
  unusedPictureCropLayer,
} from './controlled-sources.js';
import { storedOutput } from './materialized.js';

const owner = { namespace: 'clerk', subject: 'owner' };
export const sdrSrgb = {
  range: 'sdr',
  gamut: 'srgb',
  depth: { kind: 'single', bits: 8 },
  alpha: 'opaque',
} as const;
const inspected: SourceInspection = { status: 'inspected', facts: sdrSrgb };
export const looseGate: ReuseQualityGate = {
  lossyMaxPsnrLossDb: 10,
  lossyMaxP999IncreaseLevels: 255,
  losslessMinPsnrDb: 20,
  losslessMaxP999Levels: 255,
};

export function jpeg(sourceId: string, width = 3840, height = 2160): AcceptedSource {
  return {
    sourceId,
    layout: 'asset-layout-1',
    facts: {
      model: 'sdr-jpeg',
      mimeType: 'image/jpeg',
      width,
      height,
      byteLength: 100,
      digest: sourceId.padEnd(64, '0'),
      hasAlpha: false,
    },
  };
}

const storedId = (seed: string) => seed.repeat(64).slice(0, 64);
export const storedBytes = (seed: string) => new TextEncoder().encode(`stored ${seed}`);

export function stored(
  seed: string,
  source: AcceptedSource,
  width: number,
  height: number,
  overrides: Partial<MaterializedRendition['facts']> = {},
  record: Partial<Omit<MaterializedRendition, 'facts'>> = {}
): MaterializedRendition {
  const base = storedOutput({
    materializedId: storedId(seed),
    sourceId: source.sourceId,
    sourceDigest: source.facts.digest,
    bytes: storedBytes(seed),
    width,
    height,
    format: overrides.format ?? 'jpg',
  });
  return { ...base, ...record, facts: { ...base.facts, ...overrides } };
}

export function asset(
  sources: AcceptedSource[],
  materialized: MaterializedRendition[],
  defaultSourceId = sources[0]?.sourceId ?? null,
  inspections: Readonly<Record<string, SourceInspection>> = {}
): SourceState {
  return {
    asset: { id: 'asset_1', applicationId: 'wallpaper', assetType: 'wallpaper', owner },
    sourceSetRevision: '3',
    deliveryRevision: '7',
    defaultSourceId,
    initialAnalysisSourceId: defaultSourceId,
    sources,
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: Object.fromEntries(
      sources.map((source) => [source.sourceId, inspections[source.sourceId] ?? inspected])
    ),
    materialized,
  };
}

export function harness(
  initial: SourceState,
  options: {
    readonly gate?: ReuseQualityGate;
    readonly objects?: ReadonlyMap<string, Uint8Array>;
    /** Fails stored-input processing with this failure or rejects its output size. */
    readonly failStoredProcessing?: SourceFailure | 'output-limit-exceeded';
    readonly processing?: (
      job: RenditionProcessingJob
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
    readonly processorRevision?: string;
    readonly repeats?: boolean;
    readonly maxOutputBytes?: number;
    readonly rememberedOutputs?: number;
  } = {}
) {
  const objects = new Map(
    options.objects ??
      (initial.materialized ?? []).map((item) => [
        `asset_1/${item.materializedId}`,
        storedBytes(item.materializedId[0] ?? ''),
      ])
  );
  const failStored = options.failStoredProcessing;
  const storedReads: string[] = [];
  const sourceReads: string[] = [];
  const jobs: RenditionProcessingJob[] = [];
  const protections = new Set<string>();
  const reservations: string[] = [];
  const store = controlledSources(initial, undefined, (change) =>
    Effect.sync(() => {
      if (!change.readProtection) return;
      protections.add(change.readProtection.readId);
      reservations.push(change.readProtection.readId);
    })
  );
  const runtime = ManagedRuntime.make(
    sourcesLayer({
      revision: 'revision-1',
      types: initialSourcePolicies,
      ...(options.maxOutputBytes
        ? { renditionLimits: { maxOutputBytes: options.maxOutputBytes } }
        : {}),
      ...(options.rememberedOutputs ? { rememberedOutputs: options.rememberedOutputs } : {}),
      ...(options.gate ? { reuseQualityGate: options.gate } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          unusedPictureCropLayer,
          Layer.succeed(SourceStore, {
            ...store.port,
            releaseRead: (id) =>
              Effect.sync(() => {
                protections.delete(id);
              }),
          }),
          Layer.succeed(SourceBytes, {
            put: () => Effect.die('unused'),
            readCandidate: () => Effect.die('unused'),
            prepare: () => Effect.die('unused'),
            read: (sourceId) =>
              Effect.sync(() => {
                sourceReads.push(sourceId);
                return {
                  bytes: (async function* () {
                    yield new Uint8Array(1);
                  })(),
                  close: () => Effect.void,
                  closed: Effect.void,
                };
              }),
          }),
          Layer.succeed(
            MaterializedBytes,
            controlledMaterializedBytes(objects, (id) => storedReads.push(id))
          ),
          Layer.succeed(MandatoryInspection, { inspect: () => Effect.die('unused') }),
          Layer.succeed(
            RenditionProcessor,
            controlledRenditionProcessor({
              onJob: (job) => jobs.push(job),
              ...(options.processorRevision ? { revision: options.processorRevision } : {}),
              ...(options.repeats === undefined ? {} : { repeats: options.repeats }),
              ...(options.processing ? { onProcess: options.processing } : {}),
              ...(failStored
                ? {
                    onProcess: (job: RenditionProcessingJob) =>
                      !job.input
                        ? controlledRenditionProcessor().process(job)
                        : failStored === 'output-limit-exceeded'
                          ? Effect.succeed({ kind: 'output-limit-exceeded' as const })
                          : Effect.fail(failStored),
                  }
                : {}),
            })
          )
        )
      )
    )
  );
  const deliverEffect = (query: Record<string, unknown>, read: RenditionRead) => {
    const parsed = normalizeRenditionRequest(query);
    if (parsed.kind !== 'valid') throw new Error(parsed.reason);
    return Sources.use((sources) => sources.deliver('asset_1', parsed.request, read));
  };
  const deliver = (query: Record<string, unknown>, read: RenditionRead) =>
    runtime.runPromise(deliverEffect(query, read));
  const failure = (query: Record<string, unknown>, read: RenditionRead) =>
    runtime.runPromise(deliverEffect(query, read).pipe(Effect.flip));
  return {
    deliver,
    failure,
    runtime,
    storedReads,
    sourceReads,
    jobs,
    protections,
    /** Read reservations made so far, including released ones. */
    get reserved() {
      return reservations.length;
    },
    objects,
  };
}
