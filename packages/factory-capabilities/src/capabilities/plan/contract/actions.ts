import type { PublishedRebase, PublishedPull, RebaseProgress } from '../../rebase/index.js';

/** A concrete base is verified against the live comparison before admission. */
export type ConcreteImplementationBase =
  | { readonly kind: 'main' }
  | {
      readonly kind: 'pr';
      readonly issue: number;
      readonly pr: number;
      readonly head: string;
      /** Other issue code that must already be contained in this exact head. */
      readonly includes?: readonly number[];
    };

export type ImplementationBase =
  | ConcreteImplementationBase
  | {
      readonly kind: 'action';
      readonly id: string;
      readonly issue: number;
      readonly includes?: readonly number[];
    };

export interface ImplementationAction {
  readonly id: string;
  readonly kind: 'implement';
  readonly issue: number;
  readonly reason: string;
  readonly dependsOn: readonly string[];
  readonly base: ImplementationBase;
}

export type PullInput =
  | ({ readonly kind: 'pr' } & PublishedPull)
  | { readonly kind: 'action'; readonly id: string };

export interface RebaseAction {
  readonly id: string;
  readonly kind: 'rebase';
  readonly reason: string;
  readonly dependsOn: readonly string[];
  readonly topic: PullInput;
  readonly destination: PullInput | { readonly kind: 'branch'; readonly branch: string };
}

export type ProposedAction = ImplementationAction | RebaseAction;

export interface ConflictResolutionAction {
  readonly id: string;
  readonly kind: 'conflict-resolution';
  readonly reason: string;
  readonly dependsOn: readonly [];
  /** Managed rebase that owns this resolution and publishes its result. */
  readonly rebase: string;
}

export interface CiRepairAction {
  readonly id: string;
  readonly kind: 'ci-repair';
  readonly reason: string;
  readonly dependsOn: readonly [string];
  readonly pr: number;
  readonly head: string;
}

export type PlanAction = ProposedAction | ConflictResolutionAction | CiRepairAction;

export interface PublishedActionResult {
  readonly kind: 'published-pr';
  readonly pr: number;
  readonly url: string;
  readonly head: string;
  readonly rebase?: Omit<PublishedRebase, 'pr' | 'url' | 'head'>;
  /** Applicable check names in the passing observation that completed a repair. */
  readonly passingChecks?: readonly string[];
}

export interface CiFailureObservation {
  readonly head: string;
  readonly checks: readonly string[];
  readonly observedRevision?: number;
}

export interface AdvancedCiFailure extends CiFailureObservation {
  /** The managed worker owns this head. Only verified heads can supply lineage. */
  readonly verified: boolean;
}

export type ActionRecord = {
  readonly action: PlanAction;
  /** Failed check names retained on the CI repair's pinned head while checks rerun. */
  readonly failingChecks?: readonly string[];
  readonly failureObservedRevision?: number;
  /** Schedule revision at the start of a CI observation that could publish a passing result. */
  readonly ciPassProbe?: number;
  /** Applicable failures observed on heads other than the repair's original head. */
  readonly advancedFailures?: readonly AdvancedCiFailure[];
  /** A terminal CI repair may still have an active worker to reconcile. */
  readonly repairSlot?: true;
} & (
  | { readonly state: 'queued' }
  | {
      readonly state: 'running';
      readonly progress?: RebaseProgress;
      /** Reserves active capacity while the resolver or review outcome is unresolved. */
      readonly conflictSlot?: true;
    }
  | {
      readonly state: 'published';
      readonly result: PublishedActionResult;
      readonly publishedRevision?: number;
      /** Latest authoritative observation restoring this previously managed comparison. */
      readonly repairObservedRevision?: number;
      readonly repairObservedHead?: string;
      /** Latest authoritative observation of the comparison's open or closed state. */
      readonly repairConfirmedRevision?: number;
      /** Failures on known comparisons observed without selecting them for repair. */
      readonly observedFailures?: readonly CiFailureObservation[];
      /** The PR closed. Check for reopening separately from active repairs. */
      readonly repairRetired?: true;
      readonly repairRecheckAt?: number;
    }
  | {
      readonly state: 'failed';
      readonly reason: string;
      /** Check names assigned to a repair worker before its attempt stopped. */
      readonly attemptedChecks?: readonly string[];
      /** Verified advanced head on which the worker's attempt ended. */
      readonly failedHead?: string;
    }
);
