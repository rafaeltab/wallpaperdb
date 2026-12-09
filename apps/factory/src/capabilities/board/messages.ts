// User-facing text of the Board capability. Mutation testing does not mutate this file.
export const noUnseenPlanningFailures = 'There are no unseen planning failures.';
export const planningAttemptOutstanding = 'A planning attempt is outstanding.';
export const startPrevented =
  'Issue eligibility, capacity, pause or admission allowance prevents start.';
export const noCancellableOwningJob = 'No observed cancellable owning job.';
export const noContinuationAvailable = 'No current continuation is available.';
export const retryPrevented = 'Pause, capacity or retained launch responsibility prevents retry.';
export const noRetryableImplementationAttempt =
  'No confirmed unsuccessful implementation attempt is available to retry.';
export const managedCoverageIncomplete = 'Managed execution or wait coverage is incomplete.';
export const coordinationCoverageIncomplete = 'Coordination activity coverage is incomplete.';
export const verifyingSelectedPrerequisites =
  'Verifying selected prerequisites using the collected planning snapshot';
export const advisoryModelAssessingWork = 'Advisory model assessing eligible work';
export const readingRepositoryMetadata = 'Reading repository and managed PR metadata';
export const collectingPlanningInputs = 'Collecting initial planning inputs';
export const readingThreadMetadata = 'Reading routine T3 thread metadata';
export const admissionsPaused = 'Admissions paused';
export const concurrencyFull = 'Concurrency full';
export const admissionAllowanceExhausted = 'Admission allowance exhausted';
export const noReadyFilterMatches = 'No ready-filter matches';
export const noEligibleIssuesFoundByPlanner = 'No eligible issues found by planner';
export const plannerHasNotAssessedIssues = 'Planner has not assessed the current issues';
export const managedLifecycleObservationsIncomplete =
  'Managed lifecycle observations are missing or incomplete.';
export const lifecycleNotInstrumented = 'Lifecycle not yet instrumented.';
export const checkRunsNotObserved = 'Check runs not observed.';
export const observingManagedPullComparison = 'Observing the managed PR comparison';
export const managedGitHubWaitWatchdog = 'Managed GitHub wait and continuation watchdog';
export const refreshFailedRetainedFacts =
  'Refresh failed. Retained facts remain dated by their source.';
export const referencedIssueMetadataNotCollected =
  'Referenced issue metadata has not been collected.';
export const issueEvidenceUnavailable = 'Issue evidence is unavailable.';
export const providerFactsNotObserved = 'Provider facts have not been observed.';
export const referencedIssuesNotObserved = 'Some referenced issues have not been observed.';
export const issueDataUnavailable = 'Issue data is unavailable.';
export const pullRequestDataUnavailable = 'Pull request data is unavailable.';
export const openReadyForAgentIssueRequired = 'An open ready-for-agent issue is required.';
export const issueAlreadyAdmitted = 'Issue already admitted.';
export const projectStatusRequiredForAdmission = (status: string) =>
  `Project status must be ${status} for admission.`;
export const factoryPolicyPreventsAdmission =
  'Current factory policy or prerequisite verification prevents admission.';
export const eligibilityVerificationUnavailable =
  'Current factory eligibility verification is unavailable.';
export const fallbackRelationshipUntrustedAuthor =
  'Fallback relationship is not authored by a trusted maintainer.';
export const prerequisiteVerificationUnavailable =
  'Current-tree prerequisite verification is unavailable.';
export const prerequisiteIssueHasNoPullRequest =
  'Prerequisite issue is open and has no pull request.';
export const commandInterruptedBeforeStart =
  'Factory restarted before this command started. Nothing ran. Submit it again.';
export const commandProcessingInterrupted =
  'Command processing was interrupted. Reconcile the owning operation before submitting new work.';
export const commandWorkerAtPendingLimit =
  'The command worker is at its pending limit. Observe outstanding receipts and retry later.';
export const recoveryOpportunityAlreadyClaimed =
  'This recovery opportunity was already claimed. Observe its command before retrying.';
export const commandResponsibilityUnavailable =
  'Command responsibility unavailable. Observe before retrying.';
export const commandOwnershipUnconfirmed =
  'Command ownership could not be confirmed. Reconcile the owning operation before retrying.';
export const acceptedActionChangedBeforeExecution = 'The accepted action changed before execution.';
export const commandExecutionOutcomeUncertain =
  'Observe the owning operation and reconcile its outcome before retrying.';
export const invalidChangeCursor = 'Invalid change cursor.';
export const commandIdReusedForDifferentRequest =
  'This command ID is bound to a different request.';
export const unknownAction = 'Unknown action.';
export const commandKindMismatch = 'Command kind does not match its action.';
export const actionCurrentlyUnavailable = 'The action is currently unavailable.';
export const actionChangedRefreshBeforeRetrying = 'The action changed. Refresh before retrying.';
export const richGitHubMetadataNotObserved = 'Rich GitHub metadata has not been observed.';
export const projectFieldEvidenceUnavailable = 'Project field evidence unavailable.';
export const repairingManagedCode = 'Repairing managed code';
export const implementingAdmittedIssue = 'Implementing admitted issue';
export const publishingReviewedRepair = 'Publishing reviewed repair';
export const publishingReviewedIssueChanges = 'Publishing reviewed issue changes';
export const owningThreadMetadataUnavailable = 'Owning thread metadata unavailable.';
export const owningExecutionNotObserved = 'Owning execution not observed. Do not relaunch.';
export const planningCoverageIncomplete = 'Planning activity coverage is incomplete.';
export const historicalProposalContextNotObserved =
  'Historical proposal context is not currently observed.';
export const mergedWithoutFactoryVerification = 'Merged without factory verification.';
export const closedWithoutMerging = 'Closed without merging.';
export const comparisonNotVerifiedByFactory = 'Factory has not verified this comparison.';
export const refreshRichPullMetadata = 'Refresh rich PR metadata.';
export const individualChecksNotObserved = 'Individual checks not observed.';
export const reviewersNotObserved = 'Reviewers not observed.';
export const establishingManagedLaunchOrResumeOutcome =
  'Establishing managed launch or resume outcome';
export const repairingManagedCiFailures = 'Repairing managed CI failures';
export const publishingCiRepairs = 'Publishing CI repairs';
export const reviewingCiRepairs = 'Reviewing CI repairs';
export const independentlyReviewingAdmittedIssue = 'Independently reviewing admitted issue';
export const searchIndexChangedOrExpired =
  'The search index changed or the page expired. Restart the search.';
export const searchQueryMismatch = 'Search query does not match the page token.';
export const cyclicOrAmbiguousStackEvidence =
  'Cyclic or ambiguous stack evidence is shown as independent PRs.';
export const resolveMergeConflictOrRebase = 'Resolve the merge conflict or plan a rebase.';
export const ciFailedOnUnmanagedPullRequest =
  'CI failed on a pull request the factory does not manage.';
export const operatorReconciliationRequired = 'Operator reconciliation is required.';
export const answerInOwningThread = 'Answer in the owning T3 thread.';
export const humanReviewRequired = 'Human review is required.';
export const nextActorCannotBeEstablished = 'The next actor cannot be established.';
export const retainedPlanningFailureThreadAssociationsUnavailable =
  'Retained planning failure references this thread; issue associations are unavailable.';
export const notObserved = 'Not observed.';
