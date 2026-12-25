import type { CommandContext } from '../../lifecycle/index.js';

export interface SourceFacts {
  readonly model: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly digest: string;
  readonly animation?: {
    readonly frames: number;
    readonly loop: number;
    readonly delaysMs: readonly number[];
  };
  readonly hasAlpha?: boolean;
  readonly orientation?: number;
}

/** A crop as fractions of the picture as displayed, after its orientation is applied: `x` and
 * `y` locate the top-left corner, and all four lie within 0 to 1. */
export interface PictureCropRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export type SourceOperation = 'add' | 'replace-one' | 'replace-set';
export interface CandidateIntent {
  readonly operation: SourceOperation;
  readonly expectedSourceSetRevision: string;
  readonly targetSourceId?: string;
  readonly context?: CommandContext;
}
export interface Candidate extends CandidateIntent {
  readonly candidateId: string;
  readonly sourceId: string;
  readonly idempotencyKey: string;
  status:
    | 'awaiting-bytes'
    | 'inspecting'
    | 'awaiting-crop'
    | 'ready'
    | 'accepting'
    | 'accepted'
    | 'rejected'
    | 'cancelled';
  readonly expiresAt: string;
  readonly orphanExpiresAt: string;
  readonly temporaryExpiresAt?: string;
  readonly layout: 'asset-layout-1';
  digest?: string;
  facts?: SourceFacts;
  /** Present once the Owner sent a temporary picture instead of the Source itself. Its facts
   * describe that picture, and `facts` the crop. */
  temporary?: { readonly facts?: SourceFacts; readonly region?: PictureCropRegion };
  reason?: string;
  sourceSetRevision?: string;
}

/** When the bytes an Owner sent stop being usable and are reclaimed. */
export const temporaryInputExpiry = ({ temporaryExpiresAt, expiresAt }: Candidate) =>
  Math.min(Date.parse(temporaryExpiresAt ?? expiresAt), Date.parse(expiresAt));

/** The stored bytes of a candidate: what its Owner sent, or Asset's crop of that. */
export type CandidatePart = 'input' | 'crop';
