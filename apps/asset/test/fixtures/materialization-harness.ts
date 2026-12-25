/** The materialization capability over controlled Sources, storage, records and processing. */
import { Effect, Layer, ManagedRuntime } from 'effect';
import { parseAuthority } from '../../src/authority.js';
import {
  makeMaterializationLayer,
  Materialization,
  MaterializationStore,
  type MaterializationConfiguration,
  type TargetReport,
} from '../../src/capabilities/materialization/index.js';
import {
  initialRenditionLimits,
  initialReuseQualityGate,
  MaterializedBytes,
  MaterializedRecords,
  RenditionProcessor,
  resolveMaterialization,
  SourceFailure,
  SourceStore,
  type AcceptedSource,
  type RenditionProcessingJob,
  type RenditionProcessingResult,
  type SourceInspection,
  type SourceState,
} from '../../src/capabilities/sources/index.js';
import { authorityFixture } from './authority.js';
import { controlledMaterializationStore } from './controlled-materialization.js';
import { processed } from './materialized.js';
import {
  controlledMaterializedBytes,
  controlledRenditionProcessor,
  controlledSources,
} from './controlled-sources.js';

const configured = parseAuthority(authorityFixture()).materialization;
export const inspected: SourceInspection = {
  status: 'inspected',
  facts: { range: 'sdr', gamut: 'srgb', depth: { kind: 'single', bits: 8 }, alpha: 'opaque' },
};
export const hdrInspected: SourceInspection = {
  status: 'inspected',
  facts: { range: 'hdr', gamut: 'p3', depth: { kind: 'single', bits: 10 }, alpha: 'opaque' },
};

export function jpeg(sourceId: string, width: number, height: number): AcceptedSource {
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

export function hdrAvif(sourceId: string, width: number, height: number): AcceptedSource {
  const source = jpeg(sourceId, width, height);
  return {
    ...source,
    facts: { ...source.facts, model: 'hdr-avif', mimeType: 'image/avif' },
  };
}

export function png(
  sourceId: string,
  width: number,
  height: number,
  hasAlpha: boolean
): AcceptedSource {
  const source = jpeg(sourceId, width, height);
  return {
    ...source,
    facts: { ...source.facts, model: 'sdr-png', mimeType: 'image/png', hasAlpha },
  };
}

export function wallpaper(
  sources: AcceptedSource[],
  inspection: SourceInspection = inspected
): SourceState {
  const defaultSourceId = sources[0]?.sourceId ?? null;
  return {
    asset: {
      id: 'asset_1',
      applicationId: 'wallpaper',
      assetType: 'wallpaper',
      owner: { namespace: 'clerk', subject: 'owner' },
    },
    sourceSetRevision: '1',
    deliveryRevision: '1',
    defaultSourceId,
    initialAnalysisSourceId: defaultSourceId,
    sources,
    candidates: [],
    nonterminalCandidateCount: 0,
    inspections: Object.fromEntries(sources.map((source) => [source.sourceId, inspection])),
    materialized: [],
  };
}

export function harness(
  state: SourceState,
  options: {
    readonly configuration?: MaterializationConfiguration;
    readonly onProcess?: (
      job: RenditionProcessingJob,
      sources: ReturnType<typeof controlledSources>
    ) => Effect.Effect<RenditionProcessingResult, SourceFailure>;
    readonly recordFailures?: number;
    /** Records first, then reports the commit lost, as an ambiguous commit does. */
    readonly lostCommits?: number;
    readonly refuseRecords?: 'conflict' | 'replayed';
    /** Fails every Source read with a technical failure. */
    readonly sourcesDown?: boolean;
    /** Another Asset scheduled beside `state`. */
    readonly other?: SourceState;
  } = {}
) {
  const configuration = options.configuration ?? configured;
  const sources = controlledSources(state);
  const other = options.other && controlledSources(options.other);
  const owning = (assetId: string) => (other && assetId === other.state.asset.id ? other : sources);
  const bytes = controlledMaterializedBytes();
  const store = controlledMaterializationStore({
    revision: () => configuration.revision,
    retireRecorded: (assetId, ids) => owning(assetId).retire(assetId, ids),
  });
  const jobs: RenditionProcessingJob[] = [];
  let recordFailures = options.recordFailures ?? 0;
  let lostCommits = options.lostCommits ?? 0;
  const lost = new SourceFailure({ operation: 'record', cause: 'lost' });
  const processing: string[] = [];
  const processor = controlledRenditionProcessor({
    onAsset: (event, assetId) => processing.push(`${event} ${assetId}`),
    onProcess: (job) => {
      jobs.push(job);
      processing.push(`job ${job.assetId}`);
      return options.onProcess ? options.onProcess(job, sources) : processed(job);
    },
  });
  store.schedule(state.asset.id);
  if (options.other) store.schedule(options.other.asset.id);
  const runtime = ManagedRuntime.make(
    makeMaterializationLayer(configuration).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(MaterializationStore, store.port),
          Layer.succeed(SourceStore, {
            ...sources.port,
            transact: (assetId, ...rest) =>
              options.sourcesDown
                ? Effect.fail(new SourceFailure({ operation: 'read', cause: 'down' }))
                : owning(assetId).port.transact(assetId, ...rest),
          }),
          Layer.succeed(MaterializedRecords, {
            record: (assetId, rendition) =>
              recordFailures-- > 0
                ? Effect.fail(lost)
                : options.refuseRecords
                  ? Effect.succeed(options.refuseRecords)
                  : owning(assetId)
                      .records.record(assetId, rendition)
                      .pipe(
                        Effect.andThen((outcome) =>
                          lostCommits-- > 0 ? Effect.fail(lost) : Effect.succeed(outcome)
                        )
                      ),
          }),
          Layer.succeed(MaterializedBytes, bytes),
          Layer.succeed(RenditionProcessor, processor)
        )
      )
    )
  );
  return {
    jobs,
    /** The processor scopes and jobs of each Asset, in order. */
    processing,
    bytes,
    store,
    sources,
    run: (limit = 1) => runtime.runPromise(Materialization.use((port) => port.run(limit))),
    pendingWrites: (assetId = state.asset.id) =>
      Effect.runPromise(
        store.port.pendingWrites({
          assetId,
          applicationId: 'wallpaper',
          leaseId: '',
          attempts: 0,
          generation: 0,
        })
      ),
    report: (assetId = state.asset.id) =>
      runtime.runPromise(Materialization.use((port) => port.report(assetId))),
    dispose: () => runtime.dispose(),
  };
}

export const request = (identity: string): Record<string, unknown> => JSON.parse(identity);
export const summary = (reports: readonly TargetReport[]) =>
  reports.map(({ target, outcome }) => {
    const { width, height, range } = request(target);
    const detail = 'reason' in outcome ? outcome.reason : outcome.kind;
    return `${width}x${height} ${range}: ${outcome.kind}${detail === outcome.kind ? '' : ` (${detail})`}`;
  });

export function customTargets(...entries: Record<string, unknown>[]): MaterializationConfiguration {
  const resolved = resolveMaterialization({
    types: { wallpaper: entries },
    limits: initialRenditionLimits,
    reuse: initialReuseQualityGate,
  });
  if (resolved.kind === 'invalid') throw new Error(resolved.reason);
  return { revision: 'custom', targets: resolved.targets };
}
