export type QualifiedPathKind =
  | 'sdr-resize'
  | 'embedded-sdr-base'
  | 'hdr-to-sdr'
  | 'hdr-resize'
  | 'convert';
/** Encoding profiles whose output may be stored as a Materialized rendition. */
export type StoredProfile = 'sdr-hq-1' | 'sdr-hq-2';
/** Where a stored output's SDR pixels come from, in delivery's SDR precedence order: authored
 * SDR, the SDR base embedded beside a gain map, or derived from HDR pixels by tone mapping. */
export type SdrPrecedence = 'authored-sdr' | 'embedded-sdr-base' | 'derived';
/** The privacy profile of generated output: no EXIF, XMP or IPTC metadata survives. */
export const generatedOutputPrivacy = 'generated-output-1';
/** Fidelity and privacy provenance of a stored output, so that delivery never ranks it above
 * the pixels it was made from. */
export interface MaterializedProvenance {
  readonly path: QualifiedPathKind;
  readonly sdrPrecedence: SdrPrecedence;
  readonly privacy: typeof generatedOutputPrivacy;
}
export const isMaterializedId = (value: string) => /^[a-f0-9]{64}$/.test(value);
export type MaterializedRecordOutcome =
  | 'recorded'
  | 'replayed'
  | 'conflict'
  | 'unavailable'
  | 'invalid';
