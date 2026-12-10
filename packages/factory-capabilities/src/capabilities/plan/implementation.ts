import {
  filterRebasedCiWait,
  hasRebaseInputs,
  includedIssues,
  isImplementation,
  validateAdditions,
} from './action-plan.js';
import { Clock, Effect, Layer, Option, Schedule } from 'effect';
import {
  admissionProjectStatus,
  plannedForAdmission,
  Time,
  Unavailable,
  type Status,
} from '../job/index.js';
import type { ActionRecord, ImplementationAction } from './contract/actions.js';
import {
  Plan,
  PlanningSource,
  PlanningDiscovery,
  IPlanner,
  ScheduleStore,
  type PlanningInput,
  type PlanningIssue,
  type Proposal,
  type Preview,
  type PlanningActivity,
} from './contract.js';
import * as messages from './messages.js';
const trusted = (author: string) => author === 'rafaeltab' || author === 'zero-two-rafaeltab';
function exclusion(issue: PlanningIssue, actionBackedBase = false): string | undefined {
  if (issue.metadata?.candidate === false) return messages.contextOnlyIssue;
  if (!issue.open) return messages.closedIssue;
  if (!trusted(issue.author)) return messages.untrustedAuthor;
  if (!issue.labels.includes('ready-for-agent')) return messages.notReadyForAgent;
  if (issue.labels.includes('future-work')) return messages.postponedFutureWork;
  if (issue.labels.includes('spec')) return messages.specRequiresImplementationTickets;
  // Admission rereads the status; metadata-less inputs rely on that authoritative gate.
  if (issue.metadata && !plannedForAdmission(issue.metadata.projectStatus))
    return messages.projectStatusIsNot(admissionProjectStatus);
  return actionBackedBase ? undefined : dependencyExclusion(issue);
}
function dependencyExclusion(issue: PlanningIssue) {
  if (!issue.blockersReady) return issue.blockedReason ?? messages.explicitBlockersNotReady;
  return undefined;
}
function cycleCheck(issues: readonly PlanningIssue[]) {
  const byNumber = new Map(issues.map((issue) => [issue.number, issue]));
  const completed = new Map<number, boolean>();
  const active = new Set<number>();
  const cyclic = (number: number): boolean => {
    if (active.has(number)) return true;
    const known = completed.get(number);
    if (known !== undefined) return known;
    active.add(number);
    const result = byNumber.get(number)?.blockers.some(cyclic) ?? false;
    active.delete(number);
    completed.set(number, result);
    return result;
  };
  return cyclic;
}
function acceptedImplementationIssues(plan: readonly ActionRecord[]) {
  const issues = new Set<number>();
  for (const record of plan) {
    if (record.state !== 'failed' && isImplementation(record.action))
      issues.add(record.action.issue);
  }
  return issues;
}

function knownJobIssues(jobs: readonly Status[]) {
  return new Set(jobs.flatMap((job) => (job.kind === 'job' ? [job.intent.issue] : [])));
}

function readyOrLanded(job: Extract<Status, { kind: 'job' }>) {
  return job.delivery?.ready || job.delivery?.landed;
}

function knownInclusions(issues: readonly PlanningIssue[], jobs: readonly Status[]) {
  const known = new Set<number>();
  for (const issue of issues) {
    known.add(issue.number);
    for (const blocker of issue.blockers) known.add(blocker);
  }
  for (const job of jobs) {
    if (job.kind === 'job' && readyOrLanded(job)) known.add(job.intent.issue);
  }
  return known;
}

function jobsOutsideAcceptedActions(jobs: readonly Status[], plan: readonly ActionRecord[]) {
  const ids = new Set(
    plan.filter(({ state }) => state !== 'failed').map(({ action }) => action.id)
  );
  return jobs.filter(
    (job) =>
      job.kind === 'job' && (job.intent.actionId === undefined || !ids.has(job.intent.actionId))
  );
}

function selectionEvidence(input: PlanningInput, implementations: readonly ImplementationAction[]) {
  const jobs = knownJobs(input);
  const plan = input.actionPlan ?? [];
  return {
    jobs,
    plan,
    cyclic: cycleCheck(input.issues),
    included: knownInclusions(input.issues, jobs),
    jobIssues: knownJobIssues(jobs),
    accepted: acceptedImplementationIssues(plan),
    actionBackedJobs: implementations.some((action) => action.base.kind === 'action')
      ? jobsOutsideAcceptedActions(jobs, plan)
      : [],
  };
}

type SelectionEvidence = ReturnType<typeof selectionEvidence>;

function selectionReason(
  item: Proposal['selected'][number],
  input: PlanningInput,
  duplicates: boolean,
  evidence: SelectionEvidence,
  action?: ImplementationAction
) {
  const issue = input.issues.find((i) => i.number === item.issue);
  if (!issue) return messages.unknownIssueInProposal;
  const actionBackedBase = action?.base.kind === 'action';
  const excluded = exclusion(issue, actionBackedBase);
  if (excluded) return excluded;
  if (evidence.cyclic(item.issue)) return messages.cyclicExplicitDependencies;
  if (duplicates) return messages.duplicateIssueInProposal;
  if (actionBackedBase)
    return semanticReason(item, input.admissions, evidence, evidence.actionBackedJobs);

  const jobs = action
    ? filterRebasedCiWait(evidence.jobs, includedIssues(action), evidence.plan)
    : evidence.jobs;
  if (locallyBlocked(issue.blockers, action ? jobs : (input.jobs ?? [])))
    return messages.prerequisiteJobActiveOrParked;
  return semanticReason(item, input.admissions, evidence, jobs);
}

function inclusionReason(
  included: readonly number[],
  known: ReadonlySet<number>,
  jobs: readonly Status[]
) {
  if (new Set(included).size !== included.length) return messages.duplicateIncludedIssue;
  if (included.some((number) => !Number.isSafeInteger(number) || number < 1))
    return messages.invalidIncludedIssue;
  if (included.some((number) => !known.has(number))) return messages.unknownIncludedIssue;
  if (locallyBlocked(included, jobs)) return messages.includedImplementationUnresolved;
  return undefined;
}

function semanticReason(
  item: Proposal['selected'][number],
  admissions: PlanningInput['admissions'],
  evidence: SelectionEvidence,
  jobs: readonly Status[]
) {
  if (!item.reason.trim()) return messages.missingSemanticRationale;
  if ('dependsOn' in item || 'conflicts' in item || !Array.isArray(item.includeCodeFromIssues))
    return messages.legacyProposalNoAuthority;
  const inclusion = inclusionReason(item.includeCodeFromIssues, evidence.included, jobs);
  if (inclusion) return inclusion;
  if (evidence.jobIssues.has(item.issue)) return messages.alreadyActiveOrParked;
  if (admissions?.includes(item.issue)) return messages.alreadyAdmitted;
  if (evidence.accepted.has(item.issue)) return messages.issueAlreadyHasAcceptedAction;
  return undefined;
}
function repeated(issue: number, proposal: Proposal) {
  return (
    proposal.selected.filter((i) => i.issue === issue).length !== 1 ||
    proposal.deferred.some((i) => i.issue === issue)
  );
}
export function validate(
  proposal: Proposal,
  input: PlanningInput,
  implementations: readonly ImplementationAction[] = []
) {
  const evidence = selectionEvidence(input, implementations);
  const selectedIssues = new Set(proposal.selected.map((item) => item.issue));
  const actionBackedBases = new Set(
    implementations.filter((action) => action.base.kind === 'action').map(({ issue }) => issue)
  );
  const invalidBatch = proposal.selected.some(
    (item) =>
      !actionBackedBases.has(item.issue) &&
      item.includeCodeFromIssues?.some((number) => selectedIssues.has(number))
  );
  const omittedMandatory = proposal.selected.some((item) =>
    input.issues
      .find((issue) => issue.number === item.issue)
      ?.blockers.some(
        (number) =>
          input.issues.some((issue) => issue.number === number && issue.open) &&
          !item.includeCodeFromIssues?.includes(number)
      )
  );
  const overCapacity =
    input.maximumSelections !== undefined &&
    proposal.selected.length - actionBackedBases.size > input.maximumSelections;
  const selected: Proposal['selected'][number][] = [];
  const rejected = input.issues.flatMap((i) => {
    const reason =
      exclusion(i, actionBackedBases.has(i.number)) ??
      (evidence.cyclic(i.number) ? messages.cyclicExplicitDependencies : undefined);
    return reason ? [{ issue: i.number, reason }] : [];
  });
  for (const item of proposal.selected) {
    const reason = omittedMandatory
      ? messages.mandatoryPrerequisiteOmitted
      : invalidBatch
        ? messages.inclusionNamesUnfinishedSelectedWork
        : overCapacity
          ? messages.proposalExceedsMaximumSelections
          : selectionReason(
              item,
              input,
              repeated(item.issue, proposal),
              evidence,
              implementations.find((action) => action.issue === item.issue)
            );
    if (reason) rejected.push({ issue: item.issue, reason });
    else selected.push(item);
  }
  for (const item of proposal.deferred) rejected.push(item);
  for (const issue of input.issues) {
    if (
      !selected.some((i) => i.issue === issue.number) &&
      !rejected.some((i) => i.issue === issue.number)
    )
      rejected.push({ issue: issue.number, reason: messages.notSelectedBySemanticPlanner });
  }
  return {
    selected,
    rejected: rejected.filter(
      (item, index) =>
        rejected.findIndex(
          (other) => other.issue === item.issue && other.reason === item.reason
        ) === index
    ),
  };
}
function validateActionProposal(proposal: Proposal, input: PlanningInput) {
  const additions = proposal.additions ?? [];
  const invalid = validateAdditions(proposal, input);
  const implementations = additions.filter(isImplementation);
  const selected = implementations.map((action) => ({
    issue: action.issue,
    reason: action.reason,
    includeCodeFromIssues: includedIssues(action),
  }));
  const rejected = invalid
    ? [{ issue: 0, reason: invalid }]
    : validate({ selected, deferred: proposal.deferred }, input, implementations).rejected.filter(
        (item) => selected.some((selection) => selection.issue === item.issue)
      );
  if (rejected.length) return { additions: [], selected: [], rejected };
  return { additions, selected, rejected: proposal.deferred };
}

export const PlanLive = Layer.effect(
  Plan,
  Effect.gen(function* () {
    const source = yield* PlanningSource;
    const discovery = Option.getOrUndefined(yield* Effect.serviceOption(PlanningDiscovery));
    const planner = yield* IPlanner;
    const store = Option.getOrUndefined(yield* Effect.serviceOption(ScheduleStore));
    const time = Option.getOrUndefined(yield* Effect.serviceOption(Time));
    const now = () => (time ? time.now() : Clock.currentTimeMillis);
    let activity: PlanningActivity = {};
    let pending = false;
    let verification: { readonly startedAt: number } | null = null;
    type PreviewAttempt = Parameters<Plan['preview']>[0];
    const readPreviewInput = (attempt: PreviewAttempt) =>
      Effect.gen(function* () {
        if (attempt) yield* attempt.progress('discovery');
        const observed = attempt?.input ?? (yield* (discovery ?? source).read());
        const retained = store ? yield* store.read() : undefined;
        return boundedInput({
          ...observed,
          actionPlan: retained ? (retained.actions ?? []) : observed.actionPlan,
          maximumSelections: attempt?.maximumSelections ?? observed.maximumSelections,
        });
      });
    const blocksProposal = (input: PlanningInput, attempt: PreviewAttempt) => {
      const canProposeRebase = input.actionPlan !== undefined && hasRebaseInputs(input);
      return (
        (!input.maximumSelections && !canProposeRebase) || (input.paused && attempt?.automatic)
      );
    };
    const previewWithoutProposal = (input: PlanningInput): Preview => ({
      kind: 'preview' as const,
      selected: [],
      rejected: input.issues.map((issue) => ({
        issue: issue.number,
        reason:
          exclusion(issue) ??
          (knownJobs(input).some((job) => job.kind === 'job' && job.intent.issue === issue.number)
            ? messages.alreadyActiveOrParked
            : input.admissions?.includes(issue.number)
              ? messages.alreadyAdmitted
              : messages.noAvailableSelectionCapacity),
      })),
      input,
    });
    const runPreviewPlanner = (input: PlanningInput, attempt: PreviewAttempt) =>
      Effect.gen(function* () {
        if (attempt) yield* attempt.progress('handoff');
        const startedAt = yield* now();
        const propose = (prepared?: Effect.Effect<void>) => {
          const { requestId, automatic, attemptStartedAt } = attempt ?? {};
          return planner.propose(input, { requestId, automatic, attemptStartedAt, prepared });
        };
        const proposal = yield* (discovery ? discovery.prepare(propose) : propose()).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              activity = {};
            })
          )
        );
        return { proposal, startedAt };
      });
    const interruptedPreview = (kind: 'paused' | 'stale', input: PlanningInput): Preview =>
      kind === 'paused'
        ? { kind, selected: [], rejected: [], input }
        : {
            kind,
            selected: [],
            rejected: [
              {
                issue: 0,
                reason: messages.inputsChangedGatherAndReplan,
              },
            ],
            input,
          };
    const readModelAttempt = (attempt: PreviewAttempt) =>
      Effect.gen(function* () {
        const ownership = attempt?.automatic ? yield* planner.ownership(false) : undefined;
        return ownership?.automatic && ownership.phase === 'succeeded' && ownership.run
          ? ownership.requestId
          : undefined;
      });
    const verifyActionBackedSelections = (
      proposal: Proposal,
      preview: Preview,
      selected: Proposal['selected']
    ): Effect.Effect<Preview | undefined, Unavailable> =>
      Effect.gen(function* () {
        if (!selected.length) return undefined;
        const { input, modelAttemptId } = preview;
        const fresh = yield* source.read();
        if (requirementsIdentity(input, selected) !== requirementsIdentity(fresh, selected))
          return {
            kind: 'preview' as const,
            selected: [],
            rejected: [
              ...preview.rejected,
              ...selected.map(({ issue }) => ({
                issue,
                reason: messages.issueRequirementsChangedDuringPlanning,
              })),
            ],
            input,
            modelAttemptId,
          };
        const checked = validateActionProposal(proposal, {
          ...fresh,
          actionPlan: fresh.actionPlan ?? input.actionPlan,
          maximumSelections: input.maximumSelections,
        });
        if (!checked.additions.length)
          return { kind: 'preview' as const, ...checked, input, modelAttemptId };
        return undefined;
      });
    const verifyPreview = (
      proposal: Proposal,
      preview: Preview,
      attempt: PreviewAttempt
    ): Effect.Effect<Preview | undefined, Unavailable> =>
      Effect.gen(function* () {
        const { selected, input, modelAttemptId } = preview;
        if (selected.length) {
          verification = { startedAt: yield* Clock.currentTimeMillis };
          if (attempt) yield* attempt.progress('freshness');
        }
        const implementations = new Map(
          proposal.additions
            ?.filter(isImplementation)
            .map((action) => [action.issue, action] as const)
        );
        const actionBacked = selected.filter(
          (selection) => implementations.get(selection.issue)?.base.kind === 'action'
        );
        const unavailable = yield* Effect.forEach(selected, (selection) => {
          const action = implementations.get(selection.issue);
          const base = action?.base;
          if (base?.kind === 'action') return Effect.succeed(undefined);
          return Effect.map(
            source.verify(selection, action && base ? { ...action, base } : undefined),
            (reason) => (reason ? { issue: selection.issue, reason } : undefined)
          );
        });
        if (unavailable.some(Boolean))
          return {
            kind: 'preview' as const,
            selected: [],
            rejected: [...preview.rejected, ...unavailable.filter((item) => item !== undefined)],
            input,
            modelAttemptId,
          };
        return yield* verifyActionBackedSelections(proposal, preview, actionBacked);
      });
    return {
      verification: () => Effect.sync(() => verification),
      activity: () =>
        Effect.gen(function* () {
          // Retained model ownership also covers restart/reconciliation, without
          // launching or scanning providers. Its timestamp is the real handoff.
          const owner = yield* planner.ownership(false);
          if (
            owner &&
            !owner.retired &&
            (owner.phase === 'running' || owner.phase === 'launch-intent')
          )
            return {
              current: {
                id: owner.requestId,
                startedAt: owner.modelHandedOffAt,
              },
            };
          return activity;
        }),
      preview: (attempt) =>
        Effect.gen(function* () {
          if (pending)
            return yield* Effect.fail(new Unavailable({ operation: 'plan-busy', cause: null }));
          pending = true;
          activity = {};
          return yield* Effect.gen(function* () {
            const input = yield* readPreviewInput(attempt);
            if (blocksProposal(input, attempt)) return previewWithoutProposal(input);
            const { proposal, startedAt } = yield* runPreviewPlanner(input, attempt);
            if ('kind' in proposal) return interruptedPreview(proposal.kind, input);
            const modelAttemptId = yield* readModelAttempt(attempt);
            const validated =
              input.actionPlan !== undefined || proposal.additions
                ? validateActionProposal(proposal, input)
                : validate(proposal, input);
            const preview: Preview = { kind: 'preview', ...validated, input, modelAttemptId };
            const rejected = yield* verifyPreview(proposal, preview, attempt);
            if (rejected) return rejected;

            // An empty validated selection is not evidence of an empty proposal.
            // Invalid or unverifiable selected work must remain unknown.
            const proposedCount = proposal.selected.length + (proposal.additions?.length ?? 0);
            const acceptedCount =
              'additions' in validated ? validated.additions.length : validated.selected.length;
            if (acceptedCount === proposedCount)
              activity = {
                assessment: {
                  outcome: acceptedCount ? 'eligible' : 'no-eligible',
                  observedAt: yield* now(),
                  startedAt,
                },
              };
            return preview;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                verification = null;
                pending = false;
              })
            )
          );
        }).pipe(
          (work) =>
            !store || attempt?.automatic
              ? work
              : store
                  .withCycle(
                    Effect.gen(function* () {
                      const retained = (yield* store.read()).cycle;
                      if (retained && retained.scope === undefined)
                        return yield* Effect.fail(
                          new Unavailable({ operation: 'plan-busy', cause: null })
                        );
                      return yield* work;
                    })
                  )
                  .pipe(
                    // Only retry acquisition. A busy observation has run none of work's effects.
                    Effect.repeat({
                      while: (value: Option.Option<Preview>) => Option.isNone(value),
                      times: 20,
                      schedule: Schedule.spaced('50 millis'),
                    }),
                    Effect.flatMap(
                      Option.match({
                        onNone: () =>
                          Effect.fail(new Unavailable({ operation: 'plan-busy', cause: null })),
                        onSome: Effect.succeed,
                      })
                    )
                  ),
          Effect.withSpan('factory.plan.preview')
        ),
    };
  })
);

export function comparable(input: PlanningInput) {
  const normalize = (job: PlanningInput['job']) =>
    job.kind === 'job' ? { ...job, elapsedMs: 0 } : job;
  return {
    ...input,
    actionPlan: input.actionPlan?.length
      ? input.actionPlan.map(
          ({
            ciPassProbe: _probe,
            failureObservedRevision: _failure,
            advancedFailures,
            ...record
          }) => ({
            ...record,
            advancedFailures: advancedFailures
              ?.map(({ head, checks, verified }) => ({ head, checks, verified }))
              .sort((left, right) => left.head.localeCompare(right.head)),
            ...(record.state === 'published' && {
              repairObservedRevision: undefined,
              repairObservedHead: undefined,
              repairConfirmedRevision: undefined,
              repairRecheckAt: undefined,
              observedFailures: record.observedFailures
                ?.map(({ head, checks }) => ({ head, checks }))
                .sort((left, right) => left.head.localeCompare(right.head)),
            }),
          })
        )
      : undefined,
    job: normalize(input.job),
    jobs: input.jobs?.map(normalize),
  };
}

function knownJobs(input: PlanningInput) {
  return [input.job, ...(input.jobs ?? [])].filter(
    (job) => job.kind !== 'job' || job.delivery?.activity !== 'dependency-handback'
  );
}

export function locallyBlocked(blockers: readonly number[], jobs: readonly Status[]) {
  return blockers.some((number) =>
    jobs.some(
      (job) =>
        job.kind === 'job' &&
        job.delivery?.activity !== 'dependency-handback' &&
        job.intent.issue === number &&
        !readyOrLanded(job)
    )
  );
}

export function planningInputIdentity(input: PlanningInput) {
  return JSON.stringify(comparable(boundedInput(input)));
}

function boundedInput(input: PlanningInput): PlanningInput {
  const accepted = acceptedImplementationIssues(input.actionPlan ?? []);
  const jobIssues = knownJobIssues(knownJobs(input));
  const candidates = input.issues.filter(
    (issue) =>
      !exclusion(issue) &&
      !input.admissions?.includes(issue.number) &&
      !accepted.has(issue.number) &&
      !jobIssues.has(issue.number)
  ).length;
  const bounded = (value: number) => (value === -1 ? candidates : Math.max(0, value));
  return {
    ...input,
    maximumSelections: Math.min(
      candidates,
      input.maximumSelections ??
        Math.min(bounded(input.capacity.concurrency), bounded(input.capacity.admission))
    ),
  };
}

// Factory no longer posts this receipt; issues retain historical copies from retired joins.
// The exact generated receipt records preparation, not a change to the authorized task.
// Keep edited receipts and all other maintainer comments in the freshness comparison.
const joinEvidence =
  /^Verified issue-only join: https:\/\/github\.com\/rafaeltab\/wallpaperdb\/pull\/[1-9]\d* at [a-f0-9]{40}, tree [a-f0-9]{40}, parent [a-f0-9]{40}\. CI passed on this replayed tree\. Original independent review commit [a-f0-9]{40}; prior published head [a-f0-9]{40}\. Automatic replays retain original review; conflict recovery records classification and applicable review separately in durable operation state\.$/;

export function requirementsIdentity(input: PlanningInput, selected: Proposal['selected']) {
  const numbers = new Set(selected.flatMap((item) => [item.issue, ...item.includeCodeFromIssues]));
  if (!selected.length)
    input.issues.forEach((issue) => {
      numbers.add(issue.number);
    });
  for (const number of numbers) {
    const issue = input.issues.find((item) => item.number === number);
    issue?.parents.forEach((parent) => {
      numbers.add(parent);
    });
    issue?.blockers.forEach((blocker) => {
      numbers.add(blocker);
    });
  }
  return JSON.stringify(
    [...numbers]
      .sort((a, b) => a - b)
      .map((number) => {
        const issue = input.issues.find((item) => item.number === number);
        return issue
          ? {
              number,
              title: issue.title,
              body: issue.body,
              comments: issue.comments.filter(
                (comment) =>
                  !(
                    ['rafaeltab', 'zero-two-rafaeltab'].includes(comment.author) &&
                    joinEvidence.test(comment.body)
                  )
              ),
              author: issue.author,
              open: issue.open,
              labels: issue.labels,
              blockers: issue.blockers,
              parents: issue.parents,
              candidate: issue.metadata?.candidate,
            }
          : { number, missing: true };
      })
  );
}
