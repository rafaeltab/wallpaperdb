import { Context, type Effect } from 'effect';
import type { CommandContext, Owner } from '../../lifecycle/index.js';
import type { SourceBytesPort, SourceOutcome, SourceUpload } from '../contract.js';
import type { PictureCropRegion } from './candidates.js';
import type { SourceFailure } from './failure.js';

/** The candidate route for a picture that only Asset can crop. The picture stays private to its
 * Owner and is never a Source: accepting the candidate accepts the crop. The stored picture is
 * reclaimed when the candidate ends, or when its recorded expiry passes. */
export interface TemporaryPicturesPort {
  readonly upload: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    bytes: SourceUpload,
    context?: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
  /** A candidate takes one region. Repeating that region continues its crop; another region
   * needs another candidate. */
  readonly crop: (
    owner: Owner,
    assetId: string,
    candidateId: string,
    region: PictureCropRegion,
    context?: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure>;
}
export class TemporaryPictures extends Context.Service<TemporaryPictures, TemporaryPicturesPort>()(
  'wallpaperdb.asset.sources.TemporaryPictures'
) {}

/** Candidate bytes besides an accepted Source: reading the temporary picture and conditionally
 * storing its crop. */
export interface TemporaryPictureBytesPort {
  readonly read: (candidateId: string) => ReturnType<SourceBytesPort['read']>;
  readonly putCrop: (
    candidateId: string,
    bytes: Uint8Array,
    digest: string
  ) => Effect.Effect<void, SourceFailure>;
}
export class TemporaryPictureBytes extends Context.Service<
  TemporaryPictureBytes,
  TemporaryPictureBytesPort
>()('wallpaperdb.asset.sources.TemporaryPictureBytes') {}
