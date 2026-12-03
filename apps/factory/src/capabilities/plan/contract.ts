import type {
  ActionRecord,
  CiRepairAction,
  ConcreteImplementationBase,
  ImplementationAction,
  ProposedAction,
} from './action-contract.js';
import { Context, type Effect, type Option } from 'effect';
import type { Status, Unavailable, RecoveryStatus } from '../job/index.js';
import type { PublishedRebase } from '../rebase/index.js';
export const requiredPermissions = [
  'issues-read',
  'issues-write',
  'pull-requests-read',
  'pull-requests-write',
  'project-read',
  'project-write',
  'git-fetch',
  'git-push',
  'actions-read',
  't3-orchestration',
] as const;

export type RequiredPermission = (typeof requiredPermissions)[number];
export type PermissionState = 'granted' | 'missing' | 'unverified';
export type PermissionObservations = Readonly<Partial<Record<RequiredPermission, PermissionState>>>;

export interface PermissionReport {
  readonly automationBlocked: boolean;
  readonly checks: readonly {
    readonly permission: RequiredPermission;
    readonly state: PermissionState;
  }[];
}

export const StartupPermissions = Context.Service<PermissionReport>(
  'wallpaperdb.factory.StartupPermissions'
);

export interface PlanningIssue {
  readonly metadata?: {
    number: number;
    url: string;
    title: string;
    open: boolean;
    candidate: boolean;
    labels: readonly string[];
    assignees: readonly string[];
    projectStatus: string | null;
    projectPriority: string | null;
    projectSize: string | null;
    commentCount: number;
    blockers: readonly number[];
    parents: readonly number[];
    pullRequests: readonly { number: number; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED' }[];
  };
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly body: string;
  readonly author: string;
  readonly open: boolean;
  readonly labels: readonly string[];
  readonly comments: readonly { author: string; body: string }[];
  readonly blockers: readonly number[];
  readonly parents: readonly number[];
  readonly blockersReady: boolean;
  readonly joinRequired?: boolean;
  readonly recovery?: {
    readonly progress: string;
    readonly active?: boolean;
    readonly classification?: 'SIMPLE' | 'COMPLEX';
    readonly threadId?: string;
    readonly question?: string;
  };
  readonly blockedReason?: string;
  readonly prerequisiteEvidence: string;
  readonly prerequisite?: {
    readonly base: string;
    readonly prBase: string;
    readonly evidence: string;
  };
}
export interface PlanningInput {
  readonly actionPlan?: readonly ActionRecord[];
  /** Current limit for retained selections and implementations with concrete bases. */
  readonly maximumSelections?: number;
  /** Accepted issue and PR associations before CI eligibility is applied. */
  readonly publicationSources?: readonly { readonly issue: number; readonly pr: number }[];
  readonly availableCode?: readonly {
    readonly issue: number;
    readonly pr: number;
    readonly commit: string;
  }[];
  readonly issues: readonly PlanningIssue[];
  readonly job: Status;
  readonly jobs?: readonly Status[];
  readonly scheduleRevision?: number;
  readonly admissions?: readonly number[];
  readonly paused?: boolean;
  readonly capacity: { readonly concurrency: number; readonly admission: number };
}
/** Complete bounded discovery, including parent and blocker context. Failure must not yield partial facts. */
export interface PlanningSource {
  /** Read-only verification of the exact requested code and mandatory blockers. Allows
   * verified divergent code whose automatic base construction remains in this cycle.
   * For an action-backed base, Plan refreshes requirements with read and the runner
   * verifies exact code and mandatory blockers once that rebase publishes. */
  verify(
    selection: Proposal['selected'][number],
    action?: ImplementationAction & { readonly base: ConcreteImplementationBase }
  ): Effect.Effect<string | undefined, Unavailable>;
  /** Periodic discovery may coalesce demand without returning cached authority.
   * Undefined means no new observation; explicit previews and freshness checks use read. */
  poll?(): Effect.Effect<PlanningInput | undefined, Unavailable>;
  read(): Effect.Effect<PlanningInput, Unavailable>;
}
export const PlanningSource = Context.Service<PlanningSource>('wallpaperdb.factory.PlanningSource');
export interface Proposal {
  readonly additions?: readonly ProposedAction[];
  readonly selected: readonly {
    issue: number;
    reason: string;
    includeCodeFromIssues: readonly number[];
  }[];
  readonly deferred: readonly { issue: number; reason: string }[];
}
/** Preview only. No adapter may dispatch implementation work. */
export interface IPlanner {
  /** Observe exact bound ownership, including late completion, before blocking retries.
   * Unbound claims remain uncertain. Never launches a worker. With reconcile=false
   * or an exact requestId, read retained ownership without provider calls or mutations. */
  ownership(
    reconcile?: boolean,
    requestId?: string
  ): Effect.Effect<PlannerOwnership | undefined, Unavailable>;
  /** A stale result retires the previous bound run conclusively before allowing a
   * fresh request; it never launches a replacement model within this call. */
  propose(
    input: PlanningInput,
    attempt?: {
      requestId?: string;
      deadline?: number;
      automatic?: boolean;
      /** Ends pre-model input acquisition immediately before launch intent. */
      prepared?: Effect.Effect<void>;
      attemptStartedAt?: number;
    }
  ): Effect.Effect<Proposal | { readonly kind: 'paused' | 'stale' }, Unavailable>;
}
export const IPlanner = Context.Service<IPlanner>('wallpaperdb.factory.IPlanner');
export interface Preview {
  readonly additions?: readonly ProposedAction[];
  readonly modelAttemptId?: string;
  readonly kind: 'preview' | 'stale' | 'paused';
  readonly selected: Proposal['selected'];
  readonly rejected: readonly { issue: number; reason: string }[];
  readonly input: PlanningInput;
}
export interface PlanningActivity {
  readonly current?: { readonly id: string; readonly startedAt?: number };
  readonly assessment?: {
    readonly outcome: 'eligible' | 'no-eligible';
    readonly observedAt: number;
    readonly startedAt: number;
  };
}
export interface Plan {
  /** Local live-owner evidence. No retained timestamp is treated as current work. */
  verification(): Effect.Effect<{ readonly startedAt: number } | null>;
  /** Local lifecycle evidence only. No provider reads or execution authority. */
  activity?(): Effect.Effect<PlanningActivity, Unavailable>;
  preview(attempt?: {
    /** Fresh discovery gathered by this scheduler invocation, never retained across cycles. */
    input?: PlanningInput;
    maximumSelections?: number;
    requestId?: string;
    automatic?: boolean;
    attemptStartedAt?: number;
    progress: (phase: 'discovery' | 'handoff' | 'freshness') => Effect.Effect<void, Unavailable>;
  }): Effect.Effect<Preview, Unavailable>;
}
export const Plan = Context.Service<Plan>('wallpaperdb.factory.Plan');

export interface ResumeClaim {
  readonly retryThreadId?: string;
  readonly issue: number;
  readonly index: number;
  readonly questionId?: string;
  readonly runId?: string;
  readonly run?: { readonly id: string; readonly ordinal: number };
}
export interface ExecutionCycle {
  readonly requestId: string;
  readonly startedAt: number;
  /** Absent until a validated selection is durably accepted. Never a queue of future work. */
  readonly selected?: Proposal['selected'];
  readonly scope?: string;
  readonly modelAttemptId?: string;
  readonly bases?: readonly { readonly issue: number; readonly base: string }[];
  readonly concurrency: number;
  readonly allowance: number;
}
export interface ScheduleState {
  readonly actions?: readonly ActionRecord[];
  readonly ignoredCiChecks?: readonly string[];
  readonly execution?: import('../job/index.js').ExecutionSettings;
  /** Released attempts remain audit records, outside current allowance. */
  readonly released?: readonly {
    readonly admission: import('../job/index.js').Start;
    readonly jobId: string;
  }[];
  /** Stable across internal cycle bookkeeping; changes with configured controls. */
  readonly controlsRevision?: number;
  readonly cycle?: ExecutionCycle;
  /** An authorization whose recovery journal has not yet been observed. */
  readonly recovering?: readonly number[];
  readonly revision: number;
  readonly concurrency: number;
  readonly allowance: number;
  readonly paused: boolean;
  /** Durable active-slot claims for resumption or completed-stage continuation,
   * including uncertain sends, without another distinct admission. */
  readonly resuming?: readonly ResumeClaim[];
  /** Reservations survive uncertain starts. Verified dependency handback can release a
   * started reservation. A definitive pre-launch rejection can release an unused explicit
   * admission or one whose comparison was affected by a managed rebase. An unclaimed
   * explicit admission can also be released if it loses launch authorization. */
  readonly admissions: readonly import('../job/index.js').Start[];
}
/** Atomic revision compare-and-set of controls and all admission reservations.
 * A successful save is durable before any job launch. */
export interface HandbackGuard {
  readonly issue: number;
  readonly generation?: number;
  readonly jobId: string;
  readonly controlRevision: number;
}
export interface ScheduleStore {
  /** Exclusive process-independent execution-cycle ownership. Busy returns None, never
   * waits recursively. Release on interruption/process exit; retained batch state survives. */
  withCycle<A>(work: Effect.Effect<A, Unavailable>): Effect.Effect<Option.Option<A>, Unavailable>;
  read(): Effect.Effect<ScheduleState, Unavailable>;
  /** Guarded saves atomically verify exact job identity and uncancelled verification revision, retire each job journal against further mutation/delivery, and commit the schedule CAS. */
  save(
    state: ScheduleState,
    handbacks?: readonly HandbackGuard[]
  ): Effect.Effect<boolean, Unavailable>;
}
export const initialScheduleState: ScheduleState = {
  revision: -1,
  concurrency: 1,
  allowance: 1,
  paused: false,
  admissions: [],
};
export const ScheduleStore = Context.Service<ScheduleStore>('wallpaperdb.factory.ScheduleStore');
/** Isolated current-generation lifecycle per issue, including after reopening the runtime. */
export interface JobPool {
  job(
    issue: number,
    /** A terminal planned action may still have an unclaimed journal after deferral. */
    plannedAction?: true
  ): Effect.Effect<import('../job/index.js').Job, Unavailable>;
}
export const JobPool = Context.Service<JobPool>('wallpaperdb.factory.JobPool');
export interface ScheduleStatus {
  readonly recoveries?: readonly RecoveryStatus[];
  readonly state: ScheduleState;
  readonly jobs: readonly Status[];
}
/** Persist each completed external observation before downstream planning can block or fail.
 * Snapshot reads never invoke this port. It publishes no admission authority.
 * A technical publication failure aborts the current operation before downstream
 * planning/admission; it must not be represented as successfully published facts. */
export interface ScheduleObservations {
  /** Reads retained facts without reconciling or advancing a job. */
  retained?(): Effect.Effect<ScheduleStatus, Unavailable>;
  publish(snapshot: ScheduleStatus): Effect.Effect<void, Unavailable>;
}
export const ScheduleObservations = Context.Service<ScheduleObservations>(
  'wallpaperdb.factory.ScheduleObservations'
);
export interface Scheduler {
  retry(
    command: import('../job/index.js').Retry,
    revision: number
  ): Effect.Effect<import('../job/index.js').StartResult, Unavailable>;
  /** Check recovery capacity without another issue admission. Recovery journals
   * retain their active reservation. A validated completed-stage receipt reserves
   * a durable job slot here before its successor stage can be sent. */
  authorizeRecovery(
    issue: number,
    continuation?: import('../job/index.js').ContinuationReceipt
  ): Effect.Effect<boolean, Unavailable>;
  status(): Effect.Effect<ScheduleStatus, Unavailable>;
  configure(command: {
    ignoredCiChecks?: readonly string[];
    execution?: import('../job/index.js').ExecutionSettings;
    revision: number;
    concurrency: number;
    allowance: number;
    paused: boolean;
  }): Effect.Effect<
    | 'saved'
    | 'conflict'
    | 'rejected'
    | 'acknowledgement-required'
    | 'unsupported-execution'
    | 'invalid-ci-rules',
    Unavailable
  >;
  tick(base: string): Effect.Effect<ScheduleStatus, Unavailable>;
  start(
    command: import('../job/index.js').Start
  ): Effect.Effect<import('../job/index.js').StartResult, Unavailable>;
  resume(
    command: import('../job/index.js').Resume
  ): Effect.Effect<import('../job/index.js').StartResult, Unavailable>;
  cancel(jobId: string): Effect.Effect<import('../job/index.js').StartResult, Unavailable>;
}
export const Scheduler = Context.Service<Scheduler>('wallpaperdb.factory.Scheduler');

export interface PlannerOwnership {
  readonly observedExecution?: import('../job/index.js').ObservedExecution;
  readonly execution?: import('../job/index.js').ExecutionSettings;
  requestId: string;
  revision: number;
  deadline?: number;
  phase?: 'launch-intent' | 'running' | 'succeeded' | 'failed' | 'uncertain';
  run?: { threadId: string; runId: string };
  retired?: boolean;
  detail?: string;
  automatic?: boolean;
  attemptStartedAt?: number;
  modelHandedOffAt?: number;
}
export interface AttemptResult {
  kind: Exclude<Preview['kind'], 'paused'>;
  selected: Preview['selected'];
  rejected: Preview['rejected'];
  input: {
    issues: readonly {
      number: number;
      title: string;
      blockers: readonly number[];
      parents: readonly number[];
      recovery?: PlanningIssue['recovery'];
    }[];
  };
}
export interface PlanningAttempt {
  id: string;
  revision: number;
  startedAt: number;
  /** Legacy persisted attempt metadata. Model timing is owned by PlannerOwnership. */
  deadline: number;
  phase: 'discovery' | 'handoff' | 'freshness' | 'succeeded' | 'failed';
  finishedAt?: number;
  detail?: string;
  result?: AttemptResult;
}
/** Atomic creation excludes concurrent unfinished attempts. Updates compare revisions,
 * preserve identity/start/deadline and return false on conflicts. */
export interface AttemptStore {
  latest?(): Effect.Effect<PlanningAttempt | undefined, Unavailable>;
  pending(): Effect.Effect<PlanningAttempt | undefined, Unavailable>;
  get(id: string): Effect.Effect<PlanningAttempt | undefined, Unavailable>;
  create(attempt: PlanningAttempt): Effect.Effect<boolean, Unavailable>;
  save(attempt: PlanningAttempt): Effect.Effect<boolean, Unavailable>;
}
export const AttemptStore = Context.Service<AttemptStore>('wallpaperdb.factory.AttemptStore');
export interface Attempts {
  submit(id: string): Effect.Effect<AttemptSubmission, Unavailable>;
  observe(id: string): Effect.Effect<
    | (Omit<PlanningAttempt, 'phase' | 'deadline'> & {
        deadline: number | null;
        phase: string;
        elapsedMs: number;
        launch?: PlannerOwnership;
      })
    | undefined,
    Unavailable
  >;
  pending(): Effect.Effect<PlanningAttempt | undefined, Unavailable>;
  execute(id: string): Effect.Effect<void, Unavailable>;
}
export const Attempts = Context.Service<Attempts>('wallpaperdb.factory.Attempts');

export type AttemptSubmission =
  | { kind: 'permissions-blocked' }
  | { kind: 'accepted'; id: string }
  | { kind: 'busy'; id: string }
  | { kind: 'conflict' }
  | { kind: 'blocked'; requestId: string; reason: 'outstanding' | 'reconciliation-required' };

export interface PlanningDiscoveryFacts {
  readonly current: readonly { readonly id: string; readonly startedAt: number }[];
  readonly outcome: 'unknown' | 'no-ready-matches' | 'ready-matches';
  readonly completedAt?: number;
  readonly failedAt?: number;
}
/** Initial acquisition only. Freshness verification continues to use PlanningSource directly. */
export interface PlanningDiscovery {
  read(): Effect.Effect<PlanningInput, Unavailable>;
  poll(): Effect.Effect<PlanningInput | undefined, Unavailable>;
  prepare<A>(
    work: (prepared: Effect.Effect<void>) => Effect.Effect<A, Unavailable>
  ): Effect.Effect<A, Unavailable>;
  snapshot(): Effect.Effect<PlanningDiscoveryFacts>;
}
export const PlanningDiscovery = Context.Service<PlanningDiscovery>(
  'wallpaperdb.factory.PlanningDiscovery'
);

type RepairCheckObservation =
  | {
      readonly kind: 'pending';
      /** The host confirmed the pinned comparison is open and unchanged. */
      readonly comparisonOpen?: true;
    }
  | {
      readonly kind: 'passing';
      readonly head: string;
      /** Checks that actually passed on this head. */
      readonly checks: readonly string[];
      /** Exact exclusions from the saved policy used to classify this observation. */
      readonly ignored?: readonly string[];
    }
  | {
      readonly kind: 'failed';
      readonly head: string;
      /** Applicable failed names under the observed policy. */
      readonly checks: readonly string[];
      readonly author?: string;
    };

export type RepairObservation =
  | { readonly kind: 'closed' }
  | ((
      | RepairCheckObservation
      | {
          readonly kind: 'superseded';
          readonly live?: Pick<PublishedRebase, 'branch' | 'head' | 'target'>;
        }
    ) & {
      /** Authenticated failed names before applying any exclusions. */
      readonly rawFailure?: Pick<ObservedCiFailure, 'head' | 'checks'>;
      /** Worker provenance can be verified while applicable checks are still pending. */
      readonly workerVerified?: true;
    });

export function observedRepairFailure(observed?: RepairObservation) {
  if (!observed || observed.kind === 'closed') return undefined;
  return observed.rawFailure ?? (observed.kind === 'failed' ? observed : undefined);
}

export function workerVerifiedCi(observed?: RepairObservation) {
  return (
    observed?.kind === 'failed' ||
    observed?.kind === 'passing' ||
    (observed?.kind === 'pending' && observed.workerVerified === true)
  );
}

export interface CiRepairChecks {
  /** Observe current applicable CI, verifying publication and ancestry on the pinned comparison. */
  observe(
    comparison: PublishedRebase,
    checkPassingHead: boolean
  ): Effect.Effect<RepairObservation, Unavailable>;
}
export const CiRepairChecks = Context.Service<CiRepairChecks>('wallpaperdb.factory.CiRepairChecks');

type RepairWork =
  | 'pending'
  | 'parked'
  | { readonly kind: 'stopped'; readonly attemptedChecks: readonly string[] };

export interface CiRepairWorker {
  /** Start or reconcile the durable isolated worker for this action. Pending
   * retains a slot while work or launch ownership remains uncertain. Parked
   * disclaims an active worker and releases the slot without ending the action.
   * Stopped reports the assignment of a worker that ended or could not start.
   * The repair reconciler reads current CI before deciding the action outcome. */
  run(
    action: CiRepairAction,
    comparison: PublishedRebase,
    options: {
      readonly allowLaunch: boolean;
      readonly trustedHead: boolean;
      readonly failingChecks: readonly string[];
      readonly authorizeLaunch: (checks: readonly string[]) => Effect.Effect<boolean, Unavailable>;
    }
  ): Effect.Effect<RepairWork, Unavailable>;
  /** Bind a changed publication to the scoped worker's durable claim and local branch. */
  ownsHead(
    action: CiRepairAction,
    comparison: PublishedRebase,
    head: string
  ): Effect.Effect<'verified' | 'pending' | 'foreign', Unavailable>;
  release(action: CiRepairAction, comparison: PublishedRebase): Effect.Effect<void>;
}
export const CiRepairWorker = Context.Service<CiRepairWorker>('wallpaperdb.factory.CiRepairWorker');

export interface RepairDispatchOptions {
  readonly allowLaunch: boolean;
  /** Save the raw names and identify the current applicable checks eligible for a worker launch. */
  readonly retainFailures: (
    observation: RepairObservation
  ) => Effect.Effect<readonly string[], Unavailable>;
  readonly authorizeLaunch: (checks: readonly string[]) => Effect.Effect<boolean, Unavailable>;
}

export interface CiRepair {
  /** A changed head can report applicable CI only after verifying its worker provenance.
   * Pending observations can retain raw failures while ownership is unresolved. */
  observe(
    comparison: PublishedRebase,
    repair?: CiRepairAction,
    verifyKnownHeadPass?: boolean
  ): Effect.Effect<RepairObservation, Unavailable>;
  /** Start or reconcile an isolated worker for this exact action. */
  run(
    action: CiRepairAction,
    comparison: PublishedRebase,
    options: RepairDispatchOptions
  ): Effect.Effect<RepairWork, Unavailable>;
  /** Reconcile a terminal worker without launching or reading CI. Undefined means the claim is still uncertain. */
  finishedWorkerChecks?(
    action: CiRepairAction,
    comparison: PublishedRebase
  ): Effect.Effect<readonly string[] | undefined, Unavailable>;
  release?(action: CiRepairAction, comparison: PublishedRebase): Effect.Effect<void>;
}
export const CiRepair = Context.Service<CiRepair>('wallpaperdb.factory.CiRepair');

export interface CiFailureEvidence {
  readonly pr: number;
  readonly head: string;
  readonly checks: readonly string[];
  /** Schedule revision that retained this failure evidence. */
  readonly recordedRevision?: number;
}

export interface CiRepairComparisonEvidence
  extends Pick<PublishedRebase, 'pr' | 'url' | 'branch' | 'head' | 'target'> {
  readonly revision: number;
  readonly retired?: true;
}

export interface ObservedCiFailure extends Omit<CiFailureEvidence, 'recordedRevision'> {
  readonly url: string;
  readonly branch: string;
  readonly target: string;
  /** Latest schedule revision visible before the provider read started. */
  readonly observedAfterRevision?: number;
  /** Latest schedule revision visible when the provider supplied the CI rollup. */
  readonly observedAtRevision?: number;
}
