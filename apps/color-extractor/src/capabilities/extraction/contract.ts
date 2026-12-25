import { Schema } from 'effect';

export class ExtractionUnavailable extends Schema.TaggedError<ExtractionUnavailable>()(
  'ExtractionUnavailable',
  { operation: Schema.String, cause: Schema.Defect() }
) {}

/** Changes only together with the frozen algorithm; finished measurements name theirs. */
export const colorAlgorithmRevision = 'shade-hue-256-v1';
export interface ColorMeasurements {
  readonly version: typeof colorAlgorithmRevision;
  readonly sampleCount: 16384;
  readonly layers: readonly {
    readonly cutoff: number;
    readonly coverage: readonly number[];
    readonly quality: readonly number[];
  }[];
  readonly named: Readonly<Record<string, { readonly coverage: number; readonly quality: number }>>;
}
export interface MeasuredImage {
  readonly measurements: ColorMeasurements;
  readonly originalSha256: string;
}
