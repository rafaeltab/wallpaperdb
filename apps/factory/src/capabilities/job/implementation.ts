import { retryAction, retryStage } from './retry.js';
import { retireLandedExecution } from './landing.js';
import { attemptIndex, attemptIntent, matchesRestart, restartAction } from './restart.js';
import { Effect, Layer, Random, Option } from 'effect';
import {
  reconcileStages,
  currentStage,
  controlForStage,
  ciRepairOrigin,
  hasAnsweredQuestion,
  stageRunOrder,
  answerRunCurrent,
  replacesRunOrder,
  retainedRunOrder,
  retainInitialStage,
} from './stages.js';
import {
  AgentReconciliationPolicy,
  defaultAgentReconciliationLimit,
  JobReporting,
  Execution,
  Issues,
  Job,
  JobStore,
  type Control,
  type Start,
  type Intent,
  type Delivery,
  type Observation,
  type Resume,
  type Retry,
  type RunOrder,
  type StageRequest,
  type Status,
  Time,
  Unavailable,
} from './contract.js';
export const JobLive = Layer.effect(
  Job,
  Effect.gen(function* () {
    const store = yield* JobStore;
    const time = yield* Time;
    const issues = yield* Issues;
    const execution = yield* Execution;
    const policy = Option.getOrUndefined(yield* Effect.serviceOption(AgentReconciliationPolicy));
    const reporting = Option.getOrUndefined(yield* Effect.serviceOption(JobReporting));
    let executionKnown = false;
    const investigate = <A, E, R>(
      intent: Intent,
      work: Effect.Effect<A, E, R>,
      stage?: import('./contract.js').Stage
    ) =>
      Effect.gen(function* () {
        const id = yield* reporting?.investigating?.(intent, stage) ?? Effect.succeed(undefined);
        return yield* work.pipe(
          Effect.ensuring(
            id === undefined ? Effect.void : (reporting?.investigated?.(id) ?? Effect.void)
          )
        );
      });
    const prepareLaunch = (intent: Intent) =>
      (
        execution.prepareLaunch?.(intent) ??
        Effect.succeed(Effect.suspend(() => execution.launch(intent)))
      ).pipe(
        Effect.mapError(
          (cause) => new Unavailable({ operation: 'prepare-launch', cause, launchNotSent: true })
        )
      );
    const inspectLaunchBase = (command: Start, continuation = false) =>
      issues.inspect(command.issue, {
        ...(command.actionId ? { explicit: true } : {}),
        ...(continuation ? { continuation: true as const } : {}),
        base: command.base,
        includeCodeFromIssues: command.includeCodeFromIssues,
        selectionBase: command.selectionBase,
        prBase: command.prBase,
      });
    const recheckLaunchBase = (
      command: Start,
      initial: LaunchIssue,
      valid: (issue: LaunchIssue) => boolean,
      continuation = false
    ) =>
      initial.prerequisite?.pullRequest === undefined
        ? Effect.succeed(true)
        : inspectLaunchBase(command, continuation).pipe(
            Effect.map(valid),
            Effect.mapError(
              ({ operation, cause }) => new Unavailable({ operation, cause, launchNotSent: true })
            )
          );
    const rejectUnclaimedLaunch = (actionId: string) =>
      Effect.gen(function* () {
        const intent = yield* store.read();
        if (intent?.actionId !== actionId || !resumableUnclaimedLaunch(yield* store.readControl()))
          return undefined;
        const claim = yield* store.launchClaim();
        if (claim === 'claimed') return undefined;
        if (claim === 'rejected' || (yield* store.claimLaunch('rejected'))) return intent;
        return undefined;
      }).pipe(
        Effect.tap((intent) =>
          Effect.annotateCurrentSpan('outcome', intent ? 'retired' : 'declined')
        ),
        Effect.withSpan('factory.job.reject-unclaimed-launch')
      );
    const launchOwned = (intent: Intent, index: number, launch: ReturnType<Execution['launch']>) =>
      Effect.gen(function* () {
        // A new attempt has no established execution, even if its predecessor did.
        executionKnown = false;
        const result = yield* investigate(intent, launch);
        if (result.kind === 'submitted' && result.threadId) {
          // This records delivery ownership, never receipt acceptance.
          yield* retainInitialStage(store, intent, index, result.threadId);
          yield* retainOwnership(store, result.threadId);
        }
        return result;
      });
    const observeWork = (
      intent: Intent,
      investigationOwned: boolean
    ): Effect.Effect<Extract<Status, { kind: 'job' }>, Unavailable> =>
      Effect.gen(function* () {
        const generation = reporting ? yield* reporting.begin() : 0;
        let observedOwnership: { threadId: string; prUrl?: string } | undefined;
        const reportingExecution: Execution = {
          ...execution,
          sendStage: (active, request) =>
            execution
              .sendStage(active, request)
              .pipe(
                Effect.andThen(
                  () =>
                    reporting?.accepted(
                      { ...active, id: intent.id },
                      request.stage,
                      request.index,
                      request.commit,
                      request.publicationStartedAt
                    ) ?? Effect.void
                )
              ),
        };
        const reconcileObservedDelivery = (
          activeIntent: Intent,
          before: Control,
          owningStage: StageRequest | null,
          observation: Observation
        ) => {
          const owningUrl =
            before.publication?.url ?? before.prerequisite?.url ?? before.ownership?.prUrl;
          const reportingIssues: Issues = owningUrl
            ? {
                ...issues,
                pullRequest: (intent, purpose, url) =>
                  issues.pullRequest(intent, purpose, url ?? owningUrl),
              }
            : issues;
          return reconcileStages(
            store,
            reportingExecution,
            reportingIssues,
            activeIntent,
            observation,
            time,
            before,
            policy?.limit ?? defaultAgentReconciliationLimit
          ).pipe(
            (work) =>
              !investigationOwned && owningStage?.previousRunId && !owningStage.observedRunId
                ? investigate(intent, work, owningStage.stage)
                : work,
            Effect.catch((error) =>
              Effect.gen(function* () {
                if (!intent.actionId) return yield* Effect.fail(error);
                const publication = (yield* store.readControl()).publication;
                if (!publication) return yield* Effect.fail(error);
                const stage = yield* currentStage(store);
                yield* Effect.logWarning(
                  'Verified implementation publication retained during observation failure',
                  {
                    issue: intent.issue,
                    operation: error.operation,
                  }
                );
                return {
                  stage: stage?.stage ?? 'publication',
                  commit: stage?.commit ?? publication.commit,
                  ready: false,
                  landed: false,
                  active: true,
                  activity: 'waiting-for-github' as const,
                  progress: 'Publication verified. Delivery observation unavailable.',
                } satisfies Delivery;
              })
            )
          );
        };
        const observeFinalStatus = (
          activeIntent: Intent,
          control: Control,
          stage: StageRequest | null,
          observation: Observation,
          observedDelivery: Delivery | undefined
        ) =>
          Effect.gen(function* () {
            const delivery = currentHandbackDelivery(observedDelivery, control);
            const publicationLanded = delivery?.pr?.kind === 'found' && delivery.pr.landed;
            const resume = publicationLanded
              ? undefined
              : (resumeCommand(control, stage, observation) ??
                (yield* retryAction(
                  store,
                  execution,
                  issues,
                  activeIntent,
                  control,
                  stage,
                  observation,
                  delivery
                )));
            const now = yield* time.now();
            const ciRepair = yield* ciRepairOrigin(store, stage);
            const retry = publicationLanded
              ? undefined
              : yield* restartAction(store, execution, activeIntent, control, stage, observation);
            return observedJobStatus({
              intent: { ...intent, branch: activeIntent.branch },
              control,
              stage,
              resume,
              retry,
              observation,
              delivery,
              ciRepair,
              now,
              reconciliationLimit: policy?.limit ?? defaultAgentReconciliationLimit,
            });
          });
        const retainReconciledDelivery = (
          observation: Observation,
          delivery: Delivery | undefined,
          owner: string | undefined,
          observedPublication: string | undefined
        ) =>
          Effect.gen(function* () {
            // Publish adopted-stage question retention even before another found observation.
            const reportedStage = yield* currentStage(store);
            if (reportedStage) yield* controlForStage(store, reportedStage);
            yield* retainQuestionObservation(store, reportedStage, observation);
            // Reconciliation can restore a question from an adopted immutable stage.
            yield* retainQuestionClosure(store, observation);
            yield* retainPrerequisite(store, delivery);
            // Verified handback retains its exact revision until admission release.
            if (owner && delivery?.activity !== 'dependency-handback')
              yield* retainOwnership(
                store,
                owner,
                delivery?.pr?.kind === 'found' ? delivery.pr.url : observedPublication
              );
          });
        const applyObservedLanding = (
          status: ReturnType<typeof observedJobStatus>,
          activeIntent: Intent,
          stage: StageRequest | null,
          owningStage: StageRequest | null,
          observation: Observation,
          before: Control,
          control: Control
        ) =>
          Effect.gen(function* () {
            if (
              status.delivery?.landed &&
              status.delivery.active === false &&
              status.delivery.pr?.kind === 'found' &&
              (observation.kind === 'found' || observation.kind === 'unverified')
            ) {
              const retirement = yield* retireLandedExecution({
                execution,
                store,
                activeIntent,
                stage,
                owningStage,
                observation,
                before,
                control,
                pr: status.delivery.pr,
              });
              if (retirement.kind === 'reobserve') return 'reobserve' as const;
              status.execution = retirement.execution;
              if (retirement.kind === 'deferred') {
                status.delivery = { ...status.delivery, landed: false, active: true };
              } else {
                status.controlRevision = retirement.revision;
              }
            }
            return status;
          });
        const observeExecution = (before: Control) =>
          Effect.gen(function* () {
            const attempt = attemptIndex(before);
            const activeIntent = attemptIntent(intent, attempt);
            const latestStage = yield* currentStage(store);
            const owningStage = latestStage && latestStage.index >= attempt ? latestStage : null;
            const observation = yield* execution.observe(activeIntent, owningStage ?? undefined);
            executionKnown = observation.kind === 'found';
            yield* retainQuestionClosure(store, observation);
            yield* retainQuestionObservation(store, owningStage, observation);
            const owner =
              observation.kind === 'found' ? observation.threadId : owningStage?.threadId;
            return { activeIntent, owningStage, observation, owner };
          });
        type ExecutionObservation = Effect.Success<ReturnType<typeof observeExecution>>;
        const interruptCancelledOrBackfillPublication = (
          before: Control,
          { activeIntent, owningStage, observation }: ExecutionObservation
        ) =>
          Effect.gen(function* () {
            const cancelled = (yield* store.readControl()).cancelled;
            if (
              cancelled &&
              (observation.kind === 'found' ||
                (observation.kind === 'unverified' && observation.ownershipVerified))
            )
              yield* execution.interrupt(activeIntent, observation.threadId);
            // Backfill existing publications from the issue adapter, including failed CI.
            // This association is ownership evidence and does not assert readiness.
            const observedPublication = before.publication?.url;
            if (cancelled || observedPublication) return observedPublication;
            const publication = yield* backfillObservedPublication(
              store,
              issues,
              activeIntent,
              owningStage
            );
            if (!publication) return observedPublication;
            if (observedOwnership) observedOwnership.prUrl = publication.url;
            return publication.url;
          });
        const finishObservation = (
          before: Control,
          { activeIntent, owningStage, observation }: ExecutionObservation,
          delivery: Delivery | undefined
        ) =>
          Effect.gen(function* () {
            const control = yield* store.readControl();
            if (attemptIndex(control) !== attemptIndex(before)) return 'reobserve' as const;
            if (control.released) return releasedStatus(intent, control, yield* time.now());
            const stage = yield* currentStage(store);
            if (control.retirement)
              return retiredStatus(
                { ...intent, branch: activeIntent.branch },
                control,
                control.retirement,
                yield* time.now()
              );
            const status = yield* observeFinalStatus(
              activeIntent,
              control,
              stage,
              observation,
              delivery
            );
            return yield* applyObservedLanding(
              status,
              activeIntent,
              stage,
              owningStage,
              observation,
              before,
              control
            );
          });
        return yield* Effect.gen(function* () {
          const before = yield* store.readControl();
          const terminal = yield* retainedTerminalStatus({
            intent,
            control: before,
            store,
            execution,
            time,
          });
          if (terminal) {
            if (reporting) yield* reporting.observed(generation, terminal);
            return terminal;
          }
          const observed = yield* observeExecution(before);
          const { activeIntent, owningStage, observation, owner } = observed;
          if (owner) observedOwnership = { threadId: owner };
          // Execution is an observed fact even if subsequent receipt validation fails.
          // Publish it before any external validation or continuation can fail.
          if (reporting)
            yield* reportProvisionalJob({
              reporting,
              generation,
              store,
              time,
              intent,
              observation,
              owningStage,
              control: before,
            });
          // Reporting persistence may advance control without granting execution authority.
          // Reobserve under a fresh authority snapshot rather than relabel earlier evidence.
          if ((yield* store.readControl()).revision !== before.revision)
            return yield* observe(intent, investigationOwned);
          const observedPublication = yield* interruptCancelledOrBackfillPublication(
            before,
            observed
          );
          const delivery = yield* reconcileObservedDelivery(
            activeIntent,
            before,
            owningStage,
            observation
          );
          yield* retainReconciledDelivery(observation, delivery, owner, observedPublication);
          const status = yield* finishObservation(before, observed, delivery);
          if (status === 'reobserve') return yield* observe(intent, investigationOwned);
          if (reporting) yield* reporting.observed(generation, status);
          return status;
        }).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              // Reconciliation has stopped, so retaining ownership cannot revoke
              // a still-running handback decision's control revision.
              if (observedOwnership)
                yield* retainOwnership(
                  store,
                  observedOwnership.threadId,
                  observedOwnership.prUrl
                ).pipe(Effect.catch(Effect.logError));
              if (reporting) yield* reporting.failed(generation, intent, error.operation);
            })
          )
        );
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            executionKnown = false;
          })
        ),
        Effect.withSpan('factory.job.observe')
      );
    const observe = (
      intent: Intent,
      investigationOwned = false
    ): Effect.Effect<Extract<Status, { kind: 'job' }>, Unavailable> =>
      Effect.gen(function* () {
        const investigateExecution = !investigationOwned && !executionKnown;
        const work = observeWork(intent, investigationOwned || investigateExecution);
        if (!investigateExecution) return yield* work;
        const control = yield* store.readControl();
        const latest = yield* currentStage(store);
        const retained = latest && latest.index >= (control.restart?.index ?? 0) ? latest : null;
        // A retained delivery identifies a responsibility; an uncertain initial
        // implementation launch still cannot establish implementation activity.
        const stage =
          retained &&
          (retained.stage !== 'implementation' ||
            retained.previousRunId !== null ||
            retained.observedRunId)
            ? retained.stage
            : undefined;
        return yield* investigate(intent, work, stage);
      });
    const resumeQuestion = (
      intent: Intent,
      command: Extract<import('./contract.js').Resume, { questionId: string }>
    ) =>
      Effect.gen(function* () {
        const waiting = yield* currentStage(store);
        const control = yield* store.readControl();
        const activeIntent = attemptIntent(intent, control.restart?.index ?? 0);
        if (!waiting) return { kind: 'rejected' as const };
        if (!matchesResume(intent, waiting, control, command)) return { kind: 'rejected' as const };
        const observed = yield* execution.observe(activeIntent, waiting);
        if (hasAnsweredQuestion(observed, command.questionId)) return yield* observe(intent, true);
        if (!resumable(observed, waiting)) return { kind: 'rejected' as const };
        const evidence = yield* resumeEvidence(store, execution, activeIntent, waiting, observed);
        if (!evidence) return { kind: 'rejected' as const };
        const request: import('./contract.js').StageRequest = {
          ...waiting,
          index: waiting.index + 1,
          ordinal: evidence.ordinal + 1,
          previousRunId: evidence.runId,
          resume: true,
          maintainerResume: true,
          receiptProtocol: 'delivery-v1',
          observedRunId: undefined,
          question: undefined,
          deliveryIndex: undefined,
        };
        yield* store.saveStage(request);
        return yield* observe(intent, true);
      });
    const resetReconciliation = (intent: Intent, command: Extract<Resume, { runId: string }>) =>
      Effect.gen(function* () {
        const control = yield* store.readControl();
        const stage = yield* currentStage(store);
        if (!matchesReconciliationReset(intent, control, stage, command))
          return { kind: 'rejected' as const };
        const owner = yield* execution.observe(
          attemptIntent(intent, control.restart?.index ?? 0),
          stage ?? undefined
        );
        if (owner.kind !== 'found' || owner.run?.id !== command.runId)
          return { kind: 'rejected' as const };
        if (
          !(yield* store.saveControl({
            ...control,
            revision: control.revision + 1,
            reconciliation: { attempts: 0, migrated: false },
            dependencyRecovery: undefined,
          }))
        )
          return { kind: 'rejected' as const };
        return yield* observe(intent);
      });
    const deferInitialLaunch = (command: Start, existing: Intent | null) =>
      Effect.gen(function* () {
        const occupied = { kind: 'occupied' as const };
        if (command.basePullRequest === undefined) return occupied;
        const reservation = yield* store.read();
        if (
          reservation &&
          (reservation.id !== existing?.id ||
            !resumableUnclaimedLaunch(yield* store.readControl()) ||
            (yield* store.launchClaim()) !== 'unclaimed')
        )
          return occupied;
        return { ...occupied, launchDeferred: true as const };
      });
    const startWithoutEligibleBase = (
      command: Start,
      issue: LaunchIssue,
      existing: Intent | null
    ) =>
      Effect.gen(function* () {
        if (!command.actionId) return declineStart(existing);
        const terminal =
          !admissible({ ...issue, blockersReady: true }) ||
          issue.comparisonInvalid ||
          (issue.blockersReady && issue.prerequisite !== undefined) ||
          (yield* implementationBaseSuperseded(
            issues,
            command.basePullRequest,
            command.base,
            command.prBase
          ));
        if (!terminal) return yield* deferInitialLaunch(command, existing);
        if (existing && (yield* rejectUnclaimedLaunch(command.actionId)))
          return yield* observe(existing);
        return declineStart(existing);
      });
    const claimAndLaunchInitialAttempt = (
      intent: Intent,
      prepared: ReturnType<Execution['launch']>
    ) =>
      Effect.gen(function* () {
        if (yield* store.claimLaunch()) {
          const control = yield* store.readControl();
          if (control.cancelled || control.released || control.retirement || control.ownership)
            return yield* observe(intent);
          const launch = yield* launchOwned(intent, 0, prepared);
          if (launch.kind === 'submitted' && reporting)
            yield* reporting.accepted(intent, 'implementation', 0);
        }
        return yield* observe(intent);
      });
    const startWithEligibleBase = (command: Start, issue: LaunchIssue, existing: Intent | null) =>
      Effect.gen(function* () {
        let intent = existing;
        if (!intent) {
          const createdAt = yield* time.now();
          const id = `${createdAt}-${yield* Random.nextInt}-${yield* Random.nextInt}`;
          intent = {
            ...command,
            ...prerequisiteBinding(command, issue.prerequisite),
            id,
            createdAt,
            issueUrl: issue.url,
            issueTitle: issue.title,
            branch: `factory/job-${id}`,
            expectedStage: 'implementation',
            receiptProtocol: 'delivery-v1',
          };
        }
        const prepared = yield* prepareLaunch(intent);
        // Provider preparation can outlive a passing CI observation on the PR base.
        if (
          !(yield* recheckLaunchBase(command, issue, (current) =>
            eligibleLaunchBase(command, current)
          ))
        )
          return command.actionId
            ? yield* deferInitialLaunch(command, existing)
            : declineStart(existing);
        if (!existing && !(yield* store.reserve(intent))) return { kind: 'occupied' as const };
        return yield* claimAndLaunchInitialAttempt(intent, prepared);
      });
    const preflightFreshRetry = (intent: Intent, command: Retry) =>
      Effect.gen(function* () {
        const latest = yield* observe(intent);
        if (!matchesRestart(latest.retry, command)) return undefined;
        const issue = yield* inspectLaunchBase(intent, true);
        if (!eligibleRetryBase(intent, issue)) return undefined;
        const activeIntent = attemptIntent(intent, command.attempt);
        if ((yield* issues.pullRequest(activeIntent)).kind !== 'absent') return undefined;
        return issue;
      });
    const claimAndLaunchRetry = (
      jobId: string,
      active: Intent,
      index: number,
      prepared: ReturnType<Execution['launch']>
    ) =>
      Effect.gen(function* () {
        if (!(yield* store.claimStage(index))) return;
        const current = yield* store.readControl();
        if (
          current.cancelled ||
          current.released ||
          current.retirement ||
          current.dependencyRecovery
        )
          return;
        const launch = yield* launchOwned(active, index, prepared);
        if (launch.kind === 'submitted' && reporting)
          yield* reporting.accepted({ ...active, id: jobId }, 'implementation', index);
      });
    return {
      retry: (command) =>
        Effect.gen(function* () {
          const intent = yield* store.read();
          if (!intent || intent.id !== command.jobId) return { kind: 'rejected' as const };
          const issue = yield* preflightFreshRetry(intent, command);
          if (!issue) return { kind: 'rejected' as const };
          const current = yield* observe(intent);
          if (!matchesRestart(current.retry, command)) return { kind: 'rejected' as const };
          const control = yield* store.readControl();
          const stage = yield* currentStage(store);
          if (control.revision !== command.revision || stage?.index !== command.index)
            return { kind: 'rejected' as const };
          const index = stage.index + 1;
          const active = attemptIntent(intent, index);
          const prepared = yield* prepareLaunch(active);
          if (
            !(yield* recheckLaunchBase(
              intent,
              issue,
              (current) => eligibleRetryBase(intent, current),
              true
            ))
          )
            return { kind: 'rejected' as const };
          if (
            !(yield* store.saveControl({
              ...control,
              revision: control.revision + 1,
              restart: { index },
              manualRepair: undefined,
              parked: undefined,
            }))
          )
            return { kind: 'rejected' as const };
          yield* claimAndLaunchRetry(intent.id, active, index, prepared);
          return yield* observe(intent);
        }).pipe(Effect.withSpan('factory.job.retry-fresh')),
      status: () =>
        Effect.gen(function* () {
          const intent = yield* store.read();
          return intent ? yield* observe(intent) : { kind: 'empty' as const };
        }),
      readPublication: (actionId) =>
        Effect.gen(function* () {
          const intent = yield* store.read();
          return intent?.actionId === actionId
            ? (yield* store.readControl()).publication
            : undefined;
        }),
      rejectUnclaimedLaunch,
      resume: (command) =>
        Effect.gen(function* () {
          const intent = yield* store.read();
          if (!intent) return { kind: 'rejected' as const };
          if ('runId' in command && command.resetReconciliation)
            return yield* resetReconciliation(intent, command);
          const stage = (yield* currentStage(store))?.stage;
          if ('runId' in command)
            return yield* investigate(
              intent,
              retryStage(store, intent, command, (active) => observe(active, true)),
              stage
            );
          return yield* investigate(intent, resumeQuestion(intent, command), stage);
        }).pipe(Effect.withSpan('factory.job.resume')),
      cancel: (jobId) =>
        Effect.gen(function* () {
          const intent = yield* store.read();
          if (!intent || intent.id !== jobId) return { kind: 'rejected' as const };
          for (;;) {
            const state = yield* store.readControl();
            if (state.released) return { kind: 'rejected' as const };
            if (state.cancelled) break;
            if (
              yield* store.saveControl({ ...state, revision: state.revision + 1, cancelled: true })
            )
              break;
          }
          return yield* observe(intent);
        }).pipe(Effect.withSpan('factory.job.cancel')),
      start: (requested: Start) =>
        Effect.gen(function* () {
          const existing = yield* store.read();
          if (existing) {
            if (!requested.actionId || existing.actionId !== requested.actionId)
              return { kind: 'occupied' as const };
            const claim = yield* store.launchClaim();
            if (claim === 'rejected') return yield* observe(existing);
            if (claim === 'claimed') return { kind: 'occupied' as const };
            if (!resumableUnclaimedLaunch(yield* store.readControl()))
              return { kind: 'occupied' as const };
          }
          // Revalidate the durable comparison, even if a repeated caller supplied different inputs.
          const command = existing ?? requested;
          if (!validCommand(command)) return declineStart(existing);
          const issue = yield* inspectLaunchBase(command);
          if (!eligibleLaunchBase(command, issue))
            return yield* startWithoutEligibleBase(command, issue, existing);
          return yield* startWithEligibleBase(command, issue, existing);
        }).pipe(Effect.withSpan('factory.job.start')),
    } satisfies Job;
  })
);

function declineStart(existing: Intent | null) {
  return existing ? { kind: 'occupied' as const } : { kind: 'rejected' as const };
}

function validCommand(command: Start): boolean {
  return (
    Number.isSafeInteger(command.issue) &&
    command.issue > 0 &&
    command.context.length <= 16000 &&
    /^[a-f0-9]{40}$/.test(command.base)
  );
}
/** Authorization that admitted work keeps across retries, independent of project status. */
export function eligible(issue: {
  open: boolean;
  author: string;
  labels: readonly string[];
  blockersReady: boolean;
}): boolean {
  return (
    issue.open &&
    trustedAuthor(issue.author) &&
    issue.labels.includes('ready-for-agent') &&
    !issue.labels.some((label) => ['future-work', 'spec'].includes(label)) &&
    issue.blockersReady
  );
}

/** The WallpaperDB Project status an issue needs before a new admission. */
export const admissionProjectStatus = 'Planned';

/** Whether a project status permits a new admission. Unknown status never does. */
export function plannedForAdmission(projectStatus: string | null | undefined): boolean {
  return projectStatus === admissionProjectStatus;
}

/** A new admission additionally requires the issue to be Planned, so work claimed elsewhere is not admitted. */
export function admissible(
  issue: Parameters<typeof eligible>[0] & { projectStatus: string | null }
): boolean {
  return eligible(issue) && plannedForAdmission(issue.projectStatus);
}

/** The first admission rule an issue fails on its own, apart from its prerequisites. */
export function admissionRuleFailure(issue: {
  open: boolean;
  author?: string;
  labels: readonly string[];
  projectStatus?: string | null;
}): string | undefined {
  if (!issue.open) return 'Issue is closed.';
  if (!issue.author || !trustedAuthor(issue.author))
    return 'Issue author is not a trusted maintainer.';
  if (!issue.labels.includes('ready-for-agent')) return 'Issue is not labelled ready-for-agent.';
  const excluded = issue.labels.find((label) => ['future-work', 'spec'].includes(label));
  if (excluded) return `Issue is labelled ${excluded}.`;
  if (!plannedForAdmission(issue.projectStatus))
    return `Project status must be ${admissionProjectStatus} for admission.`;
  // The named rules above mirror `admissible`; a mismatch must still fail closed.
  if (
    !admissible({
      ...issue,
      author: issue.author,
      labels: [...issue.labels],
      projectStatus: issue.projectStatus ?? null,
      blockersReady: true,
    })
  )
    return 'Issue is not authorized for admission.';
  return undefined;
}

function matchesResume(
  intent: Intent,
  waiting: import('./contract.js').StageRequest,
  control: import('./contract.js').Control,
  command: { jobId: string; index: number; questionId: string }
) {
  return (
    intent.id === command.jobId &&
    !control.cancelled &&
    !control.released &&
    !control.retirement &&
    !control.dependencyRecovery &&
    waiting.index === command.index &&
    control.parked?.index === waiting.index &&
    control.parked.question.id === command.questionId
  );
}

function matchesReconciliationReset(
  intent: Intent,
  control: Control,
  stage: StageRequest | null,
  command: Extract<Resume, { runId: string }>
) {
  return (
    intent.id === command.jobId &&
    !control.cancelled &&
    !control.released &&
    !control.retirement &&
    control.revision === command.revision &&
    stage?.index === command.index
  );
}

function resumable(
  observed: import('./contract.js').Observation,
  waiting: import('./contract.js').StageRequest
): observed is Extract<import('./contract.js').Observation, { kind: 'found' }> {
  return (
    observed.kind === 'found' &&
    observed.threadId === waiting.threadId &&
    !observed.question &&
    ['completed', 'interrupted', 'failed', 'cancelled'].includes(observed.status)
  );
}

function resumeCommand(
  control: import('./contract.js').Control,
  stage: import('./contract.js').StageRequest | null,
  observation: import('./contract.js').Observation
) {
  const parked = control.parked;
  if (
    control.cancelled ||
    control.released ||
    control.dependencyRecovery ||
    !parked ||
    parked.index !== stage?.index
  )
    return undefined;
  if (hasAnsweredQuestion(observation, parked.question.id)) return undefined;
  return { index: parked.index, questionId: parked.question.id };
}

function resumeEvidence(
  store: import('./contract.js').JobStore,
  execution: import('./contract.js').Execution,
  intent: Intent,
  waiting: import('./contract.js').StageRequest,
  observed: Extract<import('./contract.js').Observation, { kind: 'found' }>
) {
  return Effect.gen(function* () {
    const evidence = observed.run
      ? {
          runId: observed.run.id,
          ordinal: observed.run.ordinal,
          ordinalSource: observed.run.ordinalSource,
        }
      : yield* execution.inspectStage(intent, waiting);
    if (!evidence) return null;
    return stageRunOrder(waiting, yield* store.readControl(), {
      id: evidence.runId,
      ordinal: evidence.ordinal,
      ordinalSource: evidence.ordinalSource,
    })
      ? evidence
      : null;
  });
}

type LaunchIssue = Effect.Success<ReturnType<Issues['inspect']>>;

function resumableUnclaimedLaunch(control: Control) {
  return !(
    control.cancelled ||
    control.released ||
    control.retirement ||
    control.restart ||
    control.ownership
  );
}

function matchesLaunchBase(command: Start, issue: LaunchIssue) {
  return (
    matchesExplicitBase(command, issue.prerequisite) &&
    matchesPrerequisite(command, issue.prerequisite)
  );
}

function eligibleLaunchBase(command: Start, issue: LaunchIssue) {
  return admissible(issue) && matchesLaunchBase(command, issue);
}

// A retry continues an existing admission, so it does not re-check project status.
function eligibleRetryBase(intent: Intent, issue: LaunchIssue) {
  return (
    eligible(issue) &&
    matchesLaunchBase(intent, issue) &&
    (!issue.prerequisite || issue.prerequisite.prBase === intent.prBase)
  );
}

function matchesExplicitBase(
  command: Start,
  prerequisite?: { prBase: string; pullRequest?: number }
) {
  return (
    !command.actionId ||
    (prerequisite !== undefined &&
      prerequisite.prBase === command.prBase &&
      prerequisite.pullRequest === command.basePullRequest)
  );
}

export function implementationBaseSuperseded(
  issues: Issues,
  pr: number | undefined,
  head: string,
  branch?: string
) {
  if (pr === undefined || !issues.observeImplementationBase) return Effect.succeed(false);
  return Effect.map(
    issues.observeImplementationBase(pr),
    (base) => !base.open || base.head !== head || (branch !== undefined && base.branch !== branch)
  );
}

function matchesPrerequisite(command: Start, prerequisite?: { base: string }) {
  return !prerequisite || command.base === prerequisite.base;
}

function prerequisiteBinding(command: Start, prerequisite?: { prBase: string; evidence: string }) {
  return prerequisite
    ? { prBase: prerequisite.prBase, prerequisiteEvidence: prerequisite.evidence }
    : { prBase: command.prBase, prerequisiteEvidence: command.prerequisiteEvidence };
}

function retainPrerequisite(
  store: import('./contract.js').JobStore,
  delivery: Delivery | undefined
) {
  return Effect.gen(function* () {
    const pr = verifiedPublication(delivery);
    if (!pr) return;
    const prerequisite = {
      url: pr.url,
      commit: pr.commit,
      reviewedCommit: pr.reviewedCommit,
      parent: pr.parent,
      base: pr.base,
    };
    for (;;) {
      const current = yield* store.readControl();
      if (current.released) return;
      if (JSON.stringify(current.prerequisite) === JSON.stringify(prerequisite)) return;
      if (yield* store.saveControl({ ...current, revision: current.revision + 1, prerequisite }))
        return;
    }
  }).pipe(Effect.withSpan('factory.job.retain-prerequisite'));
}

function verifiedPublication(delivery: Delivery | undefined) {
  if (!(delivery?.ready || delivery?.landed)) return null;
  return delivery.pr?.kind === 'found' ? delivery.pr : null;
}

function retainOwnership(
  store: import('./contract.js').JobStore,
  threadId: string,
  prUrl?: string
) {
  return Effect.gen(function* () {
    for (;;) {
      const control = yield* store.readControl();
      if (control.released) return;
      const ownership = {
        threadId,
        prUrl: prUrl ?? control.ownership?.prUrl ?? control.prerequisite?.url,
      };
      if (JSON.stringify(ownership) === JSON.stringify(control.ownership)) return;
      if (yield* store.saveControl({ ...control, revision: control.revision + 1, ownership }))
        return;
    }
  });
}

export function trustedAuthor(author: string) {
  return ['rafaeltab', 'zero-two-rafaeltab'].includes(author);
}

function retainedTerminalStatus({
  intent,
  control,
  store,
  execution,
  time,
}: {
  intent: Intent;
  control: Control;
  store: JobStore;
  execution: Execution;
  time: Time;
}): Effect.Effect<ObservedJob | undefined, Unavailable> {
  return Effect.gen(function* () {
    if (control.released) return releasedStatus(intent, control, yield* time.now());
    if (yield* rejectedUnownedLaunch(intent, control, store)) {
      return {
        kind: 'job',
        intent,
        execution: { kind: 'absent' },
        elapsedMs: Math.max(0, (yield* time.now()) - intent.createdAt),
        launchRejected: true,
      };
    }
    if (!control.retirement) return undefined;
    const activeIntent = attemptIntent(intent, control.restart?.index ?? 0);
    const status = retiredStatus(
      { ...intent, branch: activeIntent.branch },
      control,
      control.retirement,
      yield* time.now()
    );
    yield* execution.release?.(activeIntent) ?? Effect.void;
    return status;
  });
}

function rejectedUnownedLaunch(intent: Intent, control: Control, store: JobStore) {
  if (!intent.actionId || control.ownership) return Effect.succeed(false);
  return (store.launchClaim?.() ?? Effect.succeed('unclaimed')).pipe(
    Effect.map((claim) => claim === 'rejected')
  );
}

function backfillObservedPublication(
  store: JobStore,
  issues: Issues,
  intent: Intent,
  stage: StageRequest | null
) {
  return Effect.gen(function* () {
    if (!stage || !['publication', 'babysitting', 'ci'].includes(stage.stage)) return undefined;
    if ((yield* store.readControl()).ownership?.prUrl) return undefined;
    const publication = yield* issues.pullRequest(
      intent,
      intent.actionId ? 'comparison' : undefined
    );
    return publication.kind === 'found' ? publication : undefined;
  });
}

function reportProvisionalJob({
  reporting,
  generation,
  store,
  time,
  intent,
  observation,
  owningStage,
  control,
}: {
  reporting: JobReporting;
  generation: number;
  store: JobStore;
  time: Time;
  intent: Intent;
  observation: Observation;
  owningStage: StageRequest | null;
  control: Control;
}) {
  return Effect.gen(function* () {
    const stage = yield* currentStage(store);
    const ciRepair = yield* ciRepairOrigin(store, stage);
    yield* reporting
      .observed(generation, {
        kind: 'job',
        intent,
        execution: provisionalExecution(observation, owningStage, control),
        stageIndex: stage?.index,
        publicationStartedAt:
          stage?.stage === 'publication' ? stage.publicationStartedAt : undefined,
        elapsedMs: Math.max(0, (yield* time.now()) - intent.createdAt),
        delivery: stage
          ? {
              stage: stage.stage,
              commit: stage.commit,
              ready: false,
              landed: false,
              ciRepair: ciRepair || undefined,
            }
          : undefined,
      })
      // Provisional reporting cannot prevent cancellation or reconciliation.
      .pipe(Effect.catch(Effect.logError));
  });
}

function provisionalExecution(
  observation: Observation,
  owningStage: StageRequest | null,
  control: Control
) {
  return observation.kind === 'found' &&
    owningStage &&
    observation.run &&
    !currentAnswerRun(owningStage, control, observation.run)
    ? { ...observation, question: undefined }
    : observation;
}

type ObservedJob = Extract<Status, { kind: 'job' }>;

function currentHandbackDelivery(delivery: Delivery | undefined, control: Control) {
  if (
    delivery?.activity !== 'dependency-handback' ||
    (!control.cancelled && !control.released && delivery.handbackRevision === control.revision)
  )
    return delivery;
  return {
    ...delivery,
    handbackRevision: undefined,
    activity: control.cancelled ? 'cancelled' : 'continuation-pending',
    active: !control.cancelled,
    progress: control.cancelled
      ? 'Attempt cancelled.'
      : 'Handback verification superseded; retaining admission.',
  } satisfies Delivery;
}

function observedJobStatus({
  intent,
  control,
  stage,
  resume,
  retry,
  observation,
  delivery,
  ciRepair,
  now,
  reconciliationLimit,
}: {
  intent: Intent;
  control: Control;
  stage: StageRequest | null;
  resume: ObservedJob['resume'];
  retry: ObservedJob['retry'];
  observation: Observation;
  delivery: Delivery | undefined;
  ciRepair: boolean;
  now: number;
  reconciliationLimit: number;
}) {
  return {
    kind: 'job' as const,
    controlRevision: control.revision,
    stageIndex: stage?.index,
    publicationStartedAt: stage?.stage === 'publication' ? stage.publicationStartedAt : undefined,
    reconciliation: reconciliationStatus(control, reconciliationLimit),
    intent,
    publication: control.publication,
    cancelled: intent.actionId && control.cancelled ? true : undefined,
    prerequisite: control.cancelled ? undefined : control.prerequisite,
    resume,
    retry,
    execution: observation,
    delivery: observedDelivery(delivery, ciRepair),
    elapsedMs: Math.max(0, now - intent.createdAt),
  };
}

function reconciliationStatus(control: Control, limit: number) {
  if (!control.reconciliation) return undefined;
  return {
    attempts: control.reconciliation.attempts,
    migrated: control.reconciliation.migrated,
    limit,
    revision: control.revision,
  };
}

function observedDelivery(delivery: Delivery | undefined, ciRepair: boolean): Delivery | undefined {
  return delivery
    ? { ...delivery, active: delivery.active ?? !delivery.ready, ciRepair: ciRepair || undefined }
    : delivery;
}

function retiredStatus(
  intent: Intent,
  control: import('./contract.js').Control,
  retirement: NonNullable<import('./contract.js').Control['retirement']>,
  now: number
): Extract<import('./contract.js').Status, { kind: 'job' }> {
  return {
    kind: 'job',
    intent,
    controlRevision: control.revision,
    stageIndex: retirement.stageIndex,
    prerequisite: control.prerequisite,
    publication: control.publication,
    execution: { kind: 'unverified', ...retirement.execution },
    elapsedMs: Math.max(0, now - intent.createdAt),
    delivery: {
      stage: 'ci',
      commit: retirement.publication.commit,
      ready: false,
      landed: true,
      active: false,
      pr: { kind: 'found', ...retirement.publication, ready: false, landed: true },
    },
  };
}

function releasedStatus(
  intent: Intent,
  control: import('./contract.js').Control,
  now: number
): Extract<import('./contract.js').Status, { kind: 'job' }> {
  return {
    kind: 'job',
    intent,
    controlRevision: control.revision,
    execution: { kind: 'absent' },
    elapsedMs: Math.max(0, now - intent.createdAt),
    delivery: {
      stage: control.reconciliation?.pending?.stage ?? 'implementation',
      commit: control.reconciliation?.pending?.commit ?? intent.base,
      activity: 'dependency-handback',
      active: false,
      ready: false,
      landed: false,
      progress: 'Attempt released; retained for history only.',
    },
  };
}

function retainQuestionClosure(
  store: import('./contract.js').JobStore,
  observation: import('./contract.js').Observation
) {
  return Effect.gen(function* () {
    if (observation.kind !== 'found') return;
    for (;;) {
      const control = yield* store.readControl();
      const parked = control.parked;
      if (
        control.released ||
        !parked ||
        parked.closed ||
        !(
          observation.closedQuestions?.includes(parked.question.id) ||
          observation.answeredQuestions?.includes(parked.question.id)
        )
      )
        return;
      if (
        yield* store.saveControl({
          ...control,
          revision: control.revision + 1,
          parked: { ...parked, closed: true },
        })
      )
        return;
    }
  });
}

type FoundObservation = Extract<Observation, { kind: 'found' }>;
type AnswerWait = NonNullable<Control['answerWait']>;

function retainQuestionObservation(
  store: JobStore,
  stage: StageRequest | null,
  observation: Observation
) {
  return Effect.gen(function* () {
    if (observation.kind !== 'found' || !stage || stage.threadId !== observation.threadId) return;
    for (;;) {
      const control = yield* store.readControl();
      if (questionObservationStopped(control)) return;
      const latest = yield* currentStage(store);
      if (latest?.index !== stage.index) return;
      const update = questionControlUpdate(stage, control, observation);
      if (!update) return;
      if (yield* store.saveControl(update)) return;
    }
  });
}

function questionObservationStopped(control: Control) {
  return control.cancelled || control.released || control.retirement;
}

function questionControlUpdate(
  stage: StageRequest,
  control: Control,
  observation: FoundObservation
) {
  if (observation.run && !currentAnswerRun(stage, control, observation.run)) return undefined;
  const run = retainedRunOrder(observation.run);
  const answerWait = nextAnswerWait(stage.index, control.answerWait, observation, run);
  const parked = correctedParkedWait(stage.index, control.parked, run);
  if (
    parked === control.parked &&
    JSON.stringify(answerWait) === JSON.stringify(control.answerWait)
  )
    return undefined;
  return { ...control, revision: control.revision + 1, answerWait, parked };
}

function nextAnswerWait(
  index: number,
  previous: Control['answerWait'],
  observation: FoundObservation,
  run: RunOrder | undefined
): Control['answerWait'] {
  const isClosed = (id: string) =>
    observation.closedQuestions?.includes(id) || observation.answeredQuestions?.includes(id);
  if (observation.question)
    return observedQuestionWait(
      index,
      previous,
      observation.question,
      run,
      isClosed(observation.question.id)
    );
  if (
    (previous?.question && isClosed(previous.question.id)) ||
    advancesAnswerWait(index, previous, run)
  )
    return closedAnswerWait(index, previous, run);
  if (previous && replacesRunOrder(previous.run, run)) return { ...previous, run };
  return previous;
}

function observedQuestionWait(
  index: number,
  previous: Control['answerWait'],
  question: NonNullable<AnswerWait['question']>,
  run: RunOrder | undefined,
  closed: boolean | undefined
): AnswerWait {
  const same = previous?.question?.id === question.id;
  return {
    index,
    run,
    question: {
      ...question,
      startedAt: question.startedAt ?? (same ? previous?.question?.startedAt : undefined),
    },
    closed: closed || (same && previous?.closed) || undefined,
  };
}

function closedAnswerWait(
  index: number,
  previous: Control['answerWait'],
  run: RunOrder | undefined
): AnswerWait {
  return {
    index,
    run: run ?? previous?.run,
    question: previous?.index === index ? previous.question : undefined,
    closed: true,
  };
}

function advancesAnswerWait(
  index: number,
  previous: Control['answerWait'],
  run: RunOrder | undefined
) {
  if (!run) return false;
  if (!previous || previous.index !== index) return true;
  const priorRun = previous.run;
  return priorRun && run.id !== priorRun.id && run.ordinal > priorRun.ordinal;
}

function correctedParkedWait(index: number, parked: Control['parked'], run: RunOrder | undefined) {
  // Re-observation after this revision must also see the corrected adoption boundary.
  return parked?.index === index && parked.run?.id === run?.id && replacesRunOrder(parked.run, run)
    ? { ...parked, run }
    : parked;
}

function currentAnswerRun(
  stage: import('./contract.js').StageRequest,
  control: import('./contract.js').Control,
  run: import('./contract.js').ObservedRun
) {
  return (
    stageRunOrder(stage, control, run) &&
    (control.answerWait?.index !== stage.index || answerRunCurrent(control.answerWait.run, run))
  );
}
