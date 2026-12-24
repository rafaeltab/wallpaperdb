import { Context, type Effect } from 'effect';
import type { CommandContext } from '../lifecycle/index.js';
import type { AnalysisPurpose, SourceFacts, SourceFailure } from '../sources/index.js';

/** The facts an analysis needs to verify its bytes. They name no Owner or storage. */
export interface AnalysisInput {
  readonly analysisInputId: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly facts: Pick<SourceFacts, 'mimeType' | 'byteLength' | 'digest'>;
}
/** Why an input cannot be read. `unavailable` bytes expired or are gone for good, `deleted`
 * Assets end every analysis, and `unknown` covers another purpose as well as another identity. */
export type AnalysisRefusal = { readonly kind: 'unavailable' | 'deleted' | 'unknown' };
export type AnalysisAdmission =
  | { readonly kind: 'available'; readonly input: AnalysisInput }
  | AnalysisRefusal;
export type AnalysisRead =
  | {
      readonly kind: 'opened';
      readonly input: AnalysisInput;
      readonly bytes: AsyncIterable<Uint8Array>;
      readonly close: () => Effect.Effect<void>;
    }
  | AnalysisRefusal;
export interface AnalysisInputsPort {
  /** Whether the bound bytes may be read now. Reading or checking never extends their expiry. */
  readonly inspect: (
    purpose: AnalysisPurpose,
    analysisInputId: string
  ) => Effect.Effect<AnalysisAdmission, SourceFailure>;
  readonly open: (
    purpose: AnalysisPurpose,
    analysisInputId: string
  ) => Effect.Effect<AnalysisRead, SourceFailure>;
}
export class AnalysisInputs extends Context.Service<AnalysisInputs, AnalysisInputsPort>()(
  'wallpaperdb.asset.analysis-inputs.AnalysisInputs'
) {}

export interface AnalysisInputStorePort {
  /** Decides availability under the Asset's lock at `now`. A given protection is recorded for
   * the bound Source in the same transaction, so cleanup either sees it or already owns the
   * bytes. A Source that is no longer a member stays readable until its recorded expiry. */
  readonly admit: (request: {
    readonly analysisInputId: string;
    readonly purpose: AnalysisPurpose;
    readonly now: number;
    readonly protection?: { readonly readId: string; readonly expiresAt: number };
  }) => Effect.Effect<AnalysisAdmission, SourceFailure>;
}
export class AnalysisInputStore extends Context.Service<
  AnalysisInputStore,
  AnalysisInputStorePort
>()('wallpaperdb.asset.analysis-inputs.AnalysisInputStore') {}

export interface AnalysisInputNotice {
  readonly analysisInputId: string;
  readonly assetId: string;
  readonly sourceId: string;
  readonly purpose: AnalysisPurpose;
  readonly acceptedAt: string;
  readonly context: CommandContext;
}
export interface AnalysisInputOutboxPort {
  /** Unpublished acceptances in order. Publication has at-least-once delivery. */
  readonly pending: (limit: number) => Effect.Effect<readonly AnalysisInputNotice[], SourceFailure>;
  readonly published: (analysisInputId: string) => Effect.Effect<void, SourceFailure>;
}
export class AnalysisInputOutbox extends Context.Service<
  AnalysisInputOutbox,
  AnalysisInputOutboxPort
>()('wallpaperdb.asset.analysis-inputs.AnalysisInputOutbox') {}
