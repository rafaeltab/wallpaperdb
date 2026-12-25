import { Context, type Effect } from 'effect';
import type { CommandContext, LifecycleFailure } from '../lifecycle/index.js';
import type {
  RenditionLimits,
  SourceFailure,
  SourceOutcome,
  SourceUpload,
} from '../sources/index.js';

/** The caller names the Owner it acts for. It only has to match the recorded Owner. */
export interface FirstSourceTarget {
  readonly assetId: string;
  readonly ownerSubject: string;
}
/** Lets the application that created an Asset add its first Source for the Owner. Anything the
 * application may not touch is `unavailable`. */
export interface FirstSourcesPort {
  /** An Asset has one such candidate. Repeating the same bytes continues it; others conflict. */
  readonly submit: (
    target: FirstSourceTarget,
    bytes: SourceUpload,
    context: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure | LifecycleFailure>;
  readonly accept: (
    target: FirstSourceTarget,
    candidateId: string,
    context: CommandContext
  ) => Effect.Effect<SourceOutcome, SourceFailure | LifecycleFailure>;
}
export class FirstSources extends Context.Service<FirstSources, FirstSourcesPort>()(
  'wallpaperdb.asset.first-sources.FirstSources'
) {}
export interface FirstSourcesPolicy {
  readonly applicationId: string;
  readonly assetType: string;
  /** A larger animation is refused: Asset would store it but never deliver it. */
  readonly limits: Pick<RenditionLimits, 'maxAnimationFrames' | 'maxAnimationPixels'>;
}
