import { Context, type Effect } from 'effect';
import type {
  ColorMeasurements,
  ExtractionUnavailable,
  MeasuredImage,
} from '../extraction/index.js';

/** One immutable Source, bound to its Asset at first acceptance. Never another Source of it. */
export interface AnalysisRequest {
  readonly analysisInputId: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly occurrence: { readonly source: string; readonly id: string };
  readonly timestamp: string;
  readonly correlationId?: string;
  readonly causationId?: string;
}
/** `Denied` ends the analysis of a deleted Asset. `InputUnavailable` is a terminal failure: the
 * bytes are gone and nothing may replace them. */
export type AnalysisOutcome = {
  readonly _tag: 'Analyzed' | 'Denied' | 'InputUnavailable';
};
/** The algorithm revision is part of the identity of finished work. */
export interface MeasuredSource {
  readonly assetId: string;
  readonly sourceId: string;
  readonly algorithmRevision: ColorMeasurements['version'];
}

export type InputState = 'available' | 'unavailable' | 'deleted';
export interface AnalysisInputs {
  /** The complete bound bytes, verified against the Source identity and digest. */
  read(
    request: AnalysisRequest
  ): Effect.Effect<
    | { readonly state: 'available'; readonly bytes: Uint8Array }
    | { readonly state: Exclude<InputState, 'available'> },
    ExtractionUnavailable
  >;
  state(request: AnalysisRequest): Effect.Effect<InputState, ExtractionUnavailable>;
}
export const AnalysisInputs = Context.Service<AnalysisInputs>(
  'wallpaperdb.color-extractor.analysis.AnalysisInputs'
);

export interface SourceMeasurements {
  /** Same bounded decoding and algorithm as uploads, over bytes already in memory. */
  measure(bytes: Uint8Array): Effect.Effect<MeasuredImage, ExtractionUnavailable>;
}
export const SourceMeasurements = Context.Service<SourceMeasurements>(
  'wallpaperdb.color-extractor.analysis.SourceMeasurements'
);

/** `revision` counts the measurements of one Asset from 1, across algorithms, and only rises. */
export interface RecordedMeasurement extends MeasuredImage {
  readonly revision: number;
}

/** The newest measurement of one Asset. */
export interface AssetMeasurement extends RecordedMeasurement {
  readonly assetId: string;
  readonly sourceId: string;
  readonly measuredAt: string;
}
/** `after` is the ID of the last Asset already read. */
export interface AssetPage {
  readonly after: string | undefined;
  readonly limit: number;
}

/** Finished measurements outlive their input bytes, so a replay never has to read them again. */
export interface MeasurementRecords {
  find(
    source: MeasuredSource
  ): Effect.Effect<RecordedMeasurement | 'deleted' | undefined, ExtractionUnavailable>;
  /** Keeps the first record of a Source and returns whichever one is kept. A deleted Asset keeps
   * none. */
  record(
    source: MeasuredSource,
    measured: MeasuredImage
  ): Effect.Effect<RecordedMeasurement | 'deleted', ExtractionUnavailable>;
  /** Removes every measurement of these Assets and refuses new ones, in one transaction. Assets
   * without measurements are refused too. Returns how many Assets had measurements. */
  forget(assetIds: readonly string[], now: Date): Effect.Effect<number, ExtractionUnavailable>;
  /** Stops refusing Assets that were deleted at `until` or earlier. Returns how many those were. */
  removeDeletionsUntil(until: Date): Effect.Effect<number, ExtractionUnavailable>;
  assets(): Effect.Effect<readonly string[], ExtractionUnavailable>;
  /** The measurement with the highest revision of each Asset, in a stable order of Asset IDs. */
  newest(page: AssetPage): Effect.Effect<readonly AssetMeasurement[], ExtractionUnavailable>;
}
export const MeasurementRecords = Context.Service<MeasurementRecords>(
  'wallpaperdb.color-extractor.analysis.MeasurementRecords'
);

/** Completes after durable publication. Every replay of one measured Source is one event. */
export interface SourceColorEvents {
  publish(
    request: AnalysisRequest,
    measured: RecordedMeasurement
  ): Effect.Effect<void, ExtractionUnavailable>;
}
export const SourceColorEvents = Context.Service<SourceColorEvents>(
  'wallpaperdb.color-extractor.analysis.SourceColorEvents'
);

export interface AnalyzeSource {
  analyze(request: AnalysisRequest): Effect.Effect<AnalysisOutcome, ExtractionUnavailable>;
}
export const AnalyzeSource = Context.Service<AnalyzeSource>(
  'wallpaperdb.color-extractor.analysis.AnalyzeSource'
);

/** Color Extractor doesn't own Assets, so it learns from their owners that they were deleted. */
export interface DeletedAssets {
  /** The analyses of these Assets are over: their measurements go, and none come back. Repeating it
   * is safe, also for an Asset that was never measured. Returns how many Assets had measurements. */
  forget(assetIds: readonly string[]): Effect.Effect<number, ExtractionUnavailable>;
  /** Removes what is kept about deleted Assets, once no event from before their deletion can arrive.
   * Returns how many Assets that were. */
  sweep(): Effect.Effect<number, ExtractionUnavailable>;
  /** The Assets whose owners a restored database has to ask. */
  measured(): Effect.Effect<readonly string[], ExtractionUnavailable>;
}
export const DeletedAssets = Context.Service<DeletedAssets>(
  'wallpaperdb.color-extractor.analysis.DeletedAssets'
);

/** Lets a projection rebuild without the events that announced the measurements. */
export interface MeasuredAssets {
  /** The current measurement of each Asset, in a stable order of Asset IDs. */
  list(page: AssetPage): Effect.Effect<readonly AssetMeasurement[], ExtractionUnavailable>;
}
export const MeasuredAssets = Context.Service<MeasuredAssets>(
  'wallpaperdb.color-extractor.analysis.MeasuredAssets'
);
