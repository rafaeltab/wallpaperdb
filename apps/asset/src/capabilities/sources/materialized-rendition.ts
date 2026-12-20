import type { QualifiedPathKind, RenditionProcessingFacts } from './contract.js';

/** Encoding profiles whose output may be stored as a Materialized rendition. */
export type StoredProfile = 'sdr-hq-1';
/** A stored Generated rendition of one Source. It is recorded only after its bytes are durable,
 * with the actual facts of those bytes and the encoding profile that produced them. */
export interface MaterializedRendition {
  /** Immutable identity: 64 lowercase hexadecimal characters. */
  readonly materializedId: string;
  readonly sourceId: string;
  /** Digest of the Source bytes it was generated from. */
  readonly sourceDigest: string;
  readonly profileRevision: string;
  readonly facts: RenditionProcessingFacts;
  readonly provenance: MaterializedProvenance;
}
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
