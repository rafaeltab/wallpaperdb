import { Context, type Effect } from 'effect';
import type { Unavailable } from '../job/index.js';

export interface CheckEvidence {
  readonly name: string;
  readonly state: 'passed' | 'pending' | 'skipped' | 'failed';
}

export interface PullComparison {
  readonly pr: number;
  readonly url: string;
  readonly branch: string;
  readonly head: string;
  readonly target: string;
  readonly targetHead: string;
  readonly open: boolean;
  readonly sameRepository: boolean;
  readonly checks: readonly CheckEvidence[];
}

export type TargetHistory =
  | { readonly kind: 'observed'; readonly previousHeads: readonly string[] }
  | { readonly kind: 'changed' }
  | { readonly kind: 'incomplete' };

export interface RebaseHosting {
  observe(pr: number): Effect.Effect<PullComparison, Unavailable>;
  /** Read the topic and destination ref together. For a PR destination, return
   * a destination head only if that open same-repository PR agrees with the ref. */
  observeComparison(
    pr: number,
    target: string,
    destinationPr?: number
  ): Effect.Effect<
    | {
        readonly topic: Pick<
          PullComparison,
          'branch' | 'head' | 'target' | 'open' | 'sameRepository'
        >;
        readonly destinationHead: string | undefined;
      }
    | undefined,
    Unavailable
  >;
  /** Observe old target rewrites tied to this exact PR comparison and target assignment. */
  targetHistory(topic: PullComparison): Effect.Effect<TargetHistory, Unavailable>;
  /** Recheck this comparison after any local queue or pacing delay. */
  retarget(comparison: {
    readonly pr: number;
    readonly branch: string;
    readonly head: string;
    readonly previousTarget: string;
    readonly target: string;
    readonly destinationHead: string;
    readonly destinationPr?: number;
  }): Effect.Effect<boolean, Unavailable>;
}
export const RebaseHosting = Context.Service<RebaseHosting>('wallpaperdb.factory.RebaseHosting');

export interface ReplayComparison {
  readonly expectedHead: string;
  readonly boundary: string;
  readonly onto: string;
}

export interface RebaseSource {
  remoteHead(branch: string): Effect.Effect<string | undefined, Unavailable>;
  /** Return the unique most recent common ancestor of the topic and any known
   * old base head. Return undefined for missing or incomparable boundaries. */
  boundary(
    topic: string,
    oldBaseHeads: readonly string[]
  ): Effect.Effect<string | undefined, Unavailable>;
  /** Replay the pinned topic range without changing the branch. Clean up after
   * conflicts and retain the successful commit for publication from a saved checkpoint. */
  replay(
    comparison: ReplayComparison
  ): Effect.Effect<
    { kind: 'replayed'; head: string } | { kind: 'conflict' } | { kind: 'unsupported-history' },
    Unavailable
  >;
  /** Atomically replace the remote branch only when its head equals expected.
   * Lease rejection preserves the remote head for re-observation. */
  publish(
    branch: string,
    expected: string,
    head: string
  ): Effect.Effect<'published' | 'lease-rejected', Unavailable>;
}
export const RebaseSource = Context.Service<RebaseSource>('wallpaperdb.factory.RebaseSource');

export interface PublishedPull {
  readonly pr: number;
  readonly head: string;
}

export type RebaseDestination =
  | { readonly kind: 'branch'; readonly branch: string }
  | ({ readonly kind: 'pr' } & PublishedPull);

export interface RebaseRequest {
  readonly topic: PublishedPull;
  readonly destination: RebaseDestination;
}

interface PinnedComparison extends ReplayComparison {
  readonly branch: string;
  readonly previousTarget: string;
  readonly target: string;
  readonly checks: readonly CheckEvidence[];
}

export type RebaseProgress =
  | { readonly phase: 'pinned'; readonly comparison: PinnedComparison }
  | { readonly phase: 'replayed'; readonly comparison: PinnedComparison; readonly head: string };

export interface CleanRebase extends PublishedPull {
  readonly url: string;
  readonly branch: string;
  readonly previousHead: string;
  readonly previousTarget: string;
  readonly target: string;
  readonly onto: string;
  readonly previousChecks: readonly CheckEvidence[];
}

export type RebaseOutcome =
  | { readonly kind: 'checkpoint'; readonly progress: RebaseProgress }
  | { readonly kind: 'pending' }
  | { readonly kind: 'failed'; readonly reason: string }
  | { readonly kind: 'published'; readonly result: CleanRebase };

export interface ManagedRebase {
  /** Persist checkpoints before calling again. Remote effects can have an uncertain outcome. */
  advance(
    request: RebaseRequest,
    progress?: RebaseProgress
  ): Effect.Effect<RebaseOutcome, Unavailable>;
}
export const ManagedRebase = Context.Service<ManagedRebase>('wallpaperdb.factory.ManagedRebase');
