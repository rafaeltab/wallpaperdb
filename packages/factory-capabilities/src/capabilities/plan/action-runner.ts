import { Effect } from 'effect';
import {
  admissible,
  type AdmissionCheck,
  implementationBaseSuperseded,
  type ImplementationPublication,
  type Issues,
  type Start,
  type Status,
  type Unavailable,
} from '../job/index.js';
import type {
  ActionRecord,
  ConcreteImplementationBase,
  ImplementationAction,
  PublishedActionResult,
  PullInput,
  RebaseAction,
} from './contract/actions.js';
import {
  changedRebase,
  includedIssues,
  matchesImplementationBase,
  repairComparison,
} from './action-plan.js';
import type { ManagedRebase, RebaseProgress } from '../rebase/index.js';
import type { CiRepair, JobPool } from './contract.js';
import * as messages from './messages.js';

type Resolution =
  | { readonly kind: 'resolved'; readonly command: Start }
  | { readonly kind: 'blocked' }
  | { readonly kind: 'failed'; readonly reason: string };

type PublishedActionRecord = Extract<ActionRecord, { state: 'published' }>;

type ActionOutcome =
  | PublishedActionResult
  | { readonly kind: 'pending' }
  | {
      readonly kind: 'failed';
      readonly reason: string;
      readonly release?: boolean;
      readonly abandonedJobId?: string;
    };
type ImplementationOutcome = ActionOutcome | { readonly kind: 'admission-deferred' };

export interface ActionRunner {
  readonly repairEnabled: boolean;
  observeRepair: CiRepair['observe'];
  runRepair(
    repair: Parameters<CiRepair['run']>[0],
    plan: readonly ActionRecord[],
    options: Parameters<CiRepair['run']>[2]
  ): ReturnType<CiRepair['run']>;
  finishedRepairChecks: NonNullable<CiRepair['finishedWorkerChecks']>;
  releaseRepair: NonNullable<CiRepair['release']>;
  rebase(
    action: RebaseAction,
    plan: readonly ActionRecord[],
    progress?: RebaseProgress
  ): Effect.Effect<ActionOutcome | { kind: 'checkpoint'; progress: RebaseProgress }, Unavailable>;
  registerRebaseStack(
    action: RebaseAction,
    plan: readonly ActionRecord[],
    result: PublishedActionResult
  ): Effect.Effect<void>;
  resolve(
    action: ImplementationAction,
    plan: readonly ActionRecord[]
  ): Effect.Effect<Resolution, Unavailable>;
  /** The fresh admission check for a resolved action, immediately before its reservation. */
  checkAdmission(action: ImplementationAction): Effect.Effect<AdmissionCheck, Unavailable>;
  readPublication(
    action: ImplementationAction
  ): Effect.Effect<PublishedActionResult | undefined, Unavailable>;
  rejectUnclaimedLaunch(
    action: ImplementationAction
  ): Effect.Effect<{ admission: Start; jobId: string } | undefined, Unavailable>;
  /** A reservation is durable before execution. An existing job is observed, never relaunched. */
  run(
    action: ImplementationAction,
    admission: Start,
    allowStart: boolean,
    observedJob?: Status
  ): Effect.Effect<ImplementationOutcome, Unavailable>;
}

export function actionRunner(
  issues: Issues,
  jobs: JobPool,
  managedRebase?: ManagedRebase,
  ciRepair?: CiRepair
): ActionRunner {
  const implementation = {
    rejectUnclaimedLaunch: (action: ImplementationAction) =>
      Effect.gen(function* () {
        const job = yield* jobs.job(action.issue, true);
        const intent = yield* job.rejectUnclaimedLaunch?.(action.id) ?? Effect.succeed(undefined);
        if (!intent) return undefined;
        const {
          id,
          issue,
          actionId,
          generation,
          base,
          prBase,
          basePullRequest,
          context,
          prerequisiteEvidence,
          includeCodeFromIssues,
          selectionBase,
          execution,
        } = intent;
        return {
          jobId: id,
          admission: {
            issue,
            actionId,
            generation,
            base,
            prBase,
            basePullRequest,
            context,
            prerequisiteEvidence,
            includeCodeFromIssues,
            selectionBase,
            execution,
          },
        };
      }),
    checkAdmission: (action: ImplementationAction) =>
      issues.checkAdmission?.(action.issue) ?? Effect.succeed({ kind: 'admitted' as const }),
    readPublication: (action: ImplementationAction) =>
      Effect.gen(function* () {
        const job = yield* jobs.job(action.issue);
        const receipt = yield* job.readPublication(action.id);
        return receipt && publishedResult(receipt);
      }),
    resolve: (action: ImplementationAction, plan: readonly ActionRecord[]) =>
      Effect.gen(function* () {
        const expected = expectedImplementationBase(action.base, plan);
        if (expected.kind === 'failed') return expected;

        const includeCodeFromIssues = includedIssues(action);
        const facts = yield* issues.inspect(action.issue, {
          includeCodeFromIssues,
          explicit: true,
        });
        const resolution = resolveInspectedBase(action, expected, facts, includeCodeFromIssues);
        if (
          resolution.kind === 'blocked' &&
          expected.kind === 'pr' &&
          !repairPending(expected.pr, plan) &&
          (yield* implementationBaseSuperseded(issues, expected.pr, expected.head))
        )
          return { kind: 'failed', reason: messages.proposedPullBaseSuperseded } as const;
        return resolution;
      }),
    run: (
      action: ImplementationAction,
      admission: Start,
      allowStart: boolean,
      observedJob?: Status
    ) =>
      Effect.gen(function* () {
        const job = yield* jobs.job(action.issue);
        const observed = observedJob ?? (yield* job.status());
        const outcome = implementationOutcome(action, observed);
        if (outcome.kind !== 'pending' || !allowStart) return outcome;
        if (observed.kind === 'job' && observed.execution.kind !== 'absent') return outcome;
        // Only the owning job can resume an unclaimed intent or reconcile a claimed launch.
        const started = yield* job.start(admission);
        if (started.kind === 'rejected')
          return {
            kind: 'failed',
            reason: messages.jobRejectedReservedComparison,
            release: true,
          } as const;
        if (started.kind === 'occupied')
          return started.launchDeferred
            ? ({ kind: 'admission-deferred' } as const)
            : ({ kind: 'pending' } as const);
        return implementationOutcome(action, started);
      }),
  } satisfies Pick<
    ActionRunner,
    'checkAdmission' | 'readPublication' | 'rejectUnclaimedLaunch' | 'resolve' | 'run'
  >;
  return {
    ...implementation,
    repairEnabled: ciRepair !== undefined,
    observeRepair: (comparison, repair, verifyKnownHeadPass) =>
      ciRepair?.observe(comparison, repair, verifyKnownHeadPass) ??
      Effect.succeed({ kind: 'pending' }),
    runRepair: (repair, plan, options) => {
      const comparison = repairComparison(plan, repair);
      if (!comparison) return Effect.succeed({ kind: 'stopped', attemptedChecks: [] });
      return ciRepair?.run(repair, comparison, options) ?? Effect.succeed('pending');
    },
    finishedRepairChecks: (repair, comparison) =>
      ciRepair?.finishedWorkerChecks?.(repair, comparison) ?? Effect.succeed([]),
    releaseRepair: (repair, comparison) => ciRepair?.release?.(repair, comparison) ?? Effect.void,
    rebase: (action, plan, progress) =>
      Effect.gen(function* () {
        if (!managedRebase)
          return { kind: 'failed', reason: messages.managedRebaseUnavailable } as const;
        const topic = pullResult(action.topic, plan);
        const destination =
          action.destination.kind === 'branch'
            ? action.destination
            : pullResult(action.destination, plan);
        if (!topic || !destination)
          return { kind: 'failed', reason: messages.publishedRebaseInputUnavailable } as const;
        const outcome = yield* managedRebase.advance(
          { topic, destination, actionId: action.id },
          progress
        );
        if (outcome.kind !== 'published') return outcome;
        const { pr, url, head, ...rebase } = outcome.result;
        return { kind: 'published-pr', pr, url, head, rebase } as const;
      }),
    registerRebaseStack: (action, plan, { pr, head, rebase }) => {
      if (!rebase || action.destination.kind === 'branch' || !issues.registerStack)
        return Effect.void;
      const destination = pullResult(action.destination, plan);
      if (!destination) return Effect.void;
      return issues
        .registerStack({
          parent: { pr: destination.pr, branch: rebase.target },
          topic: { pr, branch: rebase.branch, head },
        })
        .pipe(Effect.ignore);
    },
  };
}

function expectedImplementationBase(
  reference: ImplementationAction['base'],
  plan: readonly ActionRecord[]
): ConcreteImplementationBase | Extract<Resolution, { kind: 'failed' }> {
  if (reference.kind !== 'action') return reference;

  const producer = plan.find(({ action }) => action.id === reference.id);
  if (producer?.state !== 'published')
    return { kind: 'failed', reason: messages.publishedImplementationBaseUnavailable };

  const { pr, head } = implementationPublication(producer, plan);
  if (!changedRebase(producer.result) && producer.action.kind !== 'ci-repair')
    return { kind: 'failed', reason: messages.unchangedRebaseBase };
  return { kind: 'pr', pr, head, issue: reference.issue, includes: reference.includes };
}

function resolveInspectedBase(
  action: ImplementationAction,
  expected: ConcreteImplementationBase,
  facts: Effect.Success<ReturnType<Issues['inspect']>>,
  includeCodeFromIssues: readonly number[]
): Resolution {
  if (!admissible({ ...facts, blockersReady: true }))
    return { kind: 'failed', reason: messages.issueNoLongerAuthorized };
  const { prerequisite, selectionBase } = facts;
  if (facts.comparisonInvalid)
    return {
      kind: 'failed',
      reason: facts.blockedReason ?? messages.proposedBaseLacksVerifiedCode,
    };
  if (!facts.blockersReady || !prerequisite || !selectionBase) return { kind: 'blocked' };
  const { base, prBase, evidence, pullRequest } = prerequisite;
  if (!matchesImplementationBase(expected, prerequisite, selectionBase))
    return { kind: 'failed', reason: messages.resolvedBaseDiffersFromProposed };
  return {
    kind: 'resolved',
    command: {
      actionId: action.id,
      issue: action.issue,
      base,
      basePullRequest: pullRequest,
      prBase,
      prerequisiteEvidence: evidence,
      includeCodeFromIssues,
      selectionBase,
      context: '',
    },
  };
}

function repairPending(pr: number, plan: readonly ActionRecord[]) {
  return plan.some(
    ({ action, state }) =>
      action.kind === 'ci-repair' && action.pr === pr && (state === 'queued' || state === 'running')
  );
}

function implementationPublication(producer: PublishedActionRecord, plan: readonly ActionRecord[]) {
  const { id } = producer.action;
  const origin = producer.action.kind === 'conflict-resolution' ? producer.action.rebase : id;
  const reachable = new Set([origin]);
  const owning = origin === id ? producer : plan.find(({ action }) => action.id === origin);
  let latest =
    owning?.state === 'published'
      ? observedPublicationRevision(owning)
      : (producer.publishedRevision ?? 0);
  let result = producer.result;
  for (const record of plan) {
    if (
      record.state === 'published' &&
      record.action.kind === 'ci-repair' &&
      reachable.has(record.action.dependsOn[0])
    ) {
      reachable.add(record.action.id);
      const revision = observedPublicationRevision(record);
      if (revision >= latest) {
        result = record.result;
        latest = revision;
      }
    }
  }
  return result;
}

function observedPublicationRevision(record: PublishedActionRecord) {
  return record.repairObservedRevision ?? record.publishedRevision ?? 0;
}

function pullResult(reference: PullInput, plan: readonly ActionRecord[]) {
  if (reference.kind === 'pr') return reference;
  const result = publicationFor(reference.id, plan);
  return result && { kind: 'pr' as const, pr: result.pr, head: result.head };
}

function publicationFor(id: string, plan: readonly ActionRecord[]) {
  const record = plan.find(({ action }) => action.id === id);
  return record?.state === 'published' ? record.result : undefined;
}

function implementationOutcome(action: ImplementationAction, status: Status): ActionOutcome {
  if (status.kind !== 'job' || status.intent.actionId !== action.id) return { kind: 'pending' };
  if (status.publication) return publishedResult(status.publication);
  if (status.launchRejected)
    return {
      kind: 'failed',
      reason: messages.unclaimedImplementationLostAuthorization,
      release: true,
      abandonedJobId: status.intent.id,
    };
  if (status.cancelled || status.delivery?.activity === 'cancelled')
    return { kind: 'failed', reason: messages.implementationCancelled };
  if (status.delivery?.landed)
    return {
      kind: 'failed',
      reason: messages.issueLandedBeforePublicationVerified,
    };
  return { kind: 'pending' };
}

function publishedResult({ pr, url, commit }: ImplementationPublication): PublishedActionResult {
  return { kind: 'published-pr', pr, url, head: commit };
}
