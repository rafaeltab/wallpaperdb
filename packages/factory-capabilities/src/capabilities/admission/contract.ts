import type { AdmissionCheck } from '../job/index.js';
import type { Facts, PullObservation } from '../observe/index.js';
import type { CiFailureEvidence } from '../plan/index.js';
import type { PublishedRebase } from '../rebase/index.js';

/** The factory's durable record of a pull request it published for an issue. */
export interface PublishedPull {
  readonly issue: number;
  readonly pr: number;
  readonly commit: string;
}

/** Local CI policy and retained evidence that qualify a published head. */
export interface AdmissionCi {
  readonly ignored: readonly string[];
  readonly failures: readonly CiFailureEvidence[];
  readonly managedRebases: readonly PublishedRebase[];
}

/** Everything an admission verdict reads. None of it is fetched while deciding. */
export interface AdmissionEvidence {
  /** Facts from one complete general sync. */
  readonly facts: Pick<Facts, 'issues' | 'pullRequests' | 'defaultBranch'>;
  readonly published: readonly PublishedPull[];
  readonly ci: AdmissionCi;
  /** Local git ancestry: whether the synced default-branch tip contains the commit. */
  readonly defaultBranchContains: (commit: string) => boolean;
}

export type PrerequisiteProof =
  | {
      readonly basis: 'verified-unmerged';
      readonly issue: number;
      readonly pr: number;
      /** Current synced head of the factory-published pull request. */
      readonly commit: string;
      readonly parent: string;
      readonly prBase: string;
      readonly branch: string;
      readonly url: string;
    }
  | {
      readonly basis: 'verified-landed';
      readonly issue: number;
      readonly pr: number;
      /** Head that the closing pull request merged. */
      readonly commit: string;
      readonly mergeCommit: string;
      /** Default branch and the synced tip that contains the merge. */
      readonly branch: string;
      readonly tip: string;
      readonly url: string;
    };

export interface PrerequisiteVerdict {
  readonly ready: boolean;
  /** Proofs for the satisfied prerequisites, including when others are unsatisfied. */
  readonly proofs: readonly PrerequisiteProof[];
  /** Why the first unsatisfied prerequisite is unsatisfied. */
  readonly reason?: string;
}

export interface AdmissionVerdict {
  readonly allowed: boolean;
  readonly blockersReady: boolean;
  readonly prerequisites: readonly PrerequisiteProof[];
  /** The first admission rule that fails. Absent when allowed. */
  readonly reason?: string;
}

/** What one fresh admission check reads: the candidate, its direct blockers and their pull requests. */
export interface FreshAdmissionFacts {
  readonly issue: {
    readonly number: number;
    readonly open: boolean;
    readonly author: string;
    readonly labels: readonly string[];
    readonly projectStatus: string | null;
    readonly blockers: readonly number[];
  };
  readonly blockers: readonly { readonly number: number; readonly open: boolean }[];
  readonly pullRequests: readonly {
    readonly number: number;
    readonly state: 'OPEN' | 'CLOSED' | 'MERGED';
    readonly head: string;
    /** Check results read for this head; absent when GitHub reported none for it. */
    readonly checkRuns: PullObservation['checkRuns'];
  }[];
}

/** The identities one fresh admission check must read for a candidate. */
export interface FreshAdmissionScope {
  readonly issue: number;
  readonly blockers: readonly number[];
  readonly pullRequests: readonly number[];
}

export type FreshAdmissionDecision = AdmissionCheck;
