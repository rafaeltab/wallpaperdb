// User-facing text of the Plan capability.
export const unchangedRebaseBase = 'Implementation base requires a changed rebase comparison';
export const explicitActionsRequireEmptySelected =
  'Propose explicit actions with an empty selected list';
export const tooManyActionAdditions = 'Too many action additions';
export const invalidRebaseInput = 'Unknown or invalid rebase input';
export const unauthorizedActionType = 'Factory does not authorize that action type';
export const invalidActionId = 'Invalid or duplicate action ID';
export const invalidRationale = 'Missing or invalid rationale';
export const invalidOrOwnedImplementationIssue = 'Invalid or already owned implementation issue';
export const invalidImplementationBase = 'Unknown or ineligible implementation base';
export const duplicateActionDependency = 'Duplicate action dependency';
export const unknownActionDependency = 'Unknown action dependency';
export const cyclicActionDependencies = 'Cyclic action dependencies';
export const directImplementationDependenciesForbidden =
  'Direct implementation dependencies are forbidden';
export const implementationBaseRequiresRebaseDependency =
  'An implementation action base must reference a rebase, conflict resolution or CI repair dependency';
export const unknownImplementationBaseTopic = 'Unknown implementation base topic';
export const wrongImplementationBaseTopicIssue = 'Implementation base names the wrong topic issue';
export const includedIssueLacksPredecessor =
  'Included issue lacks a publication or action predecessor';
export const unfinishedIncludedImplementationMissing =
  'Unfinished included implementation is missing from rebase dependencies';
export const dependencyFailed = (id: string) => `Dependency ${id} failed`;
export const proposedPullBaseSuperseded = 'Proposed PR base was superseded';
export const jobRejectedReservedComparison = 'Job rejected the reserved comparison';
export const managedRebaseUnavailable = 'Managed rebase is unavailable';
export const publishedRebaseInputUnavailable = 'Published rebase input is unavailable';
export const publishedImplementationBaseUnavailable =
  'Published implementation base is unavailable';
export const issueNoLongerAuthorized = 'Issue is no longer authorized';
export const proposedBaseLacksVerifiedCode = 'Proposed base lacks verified required code';
export const resolvedBaseDiffersFromProposed = 'Resolved base differs from proposed base';
export const unclaimedImplementationLostAuthorization =
  'Unclaimed implementation lost authorization';
export const implementationCancelled = 'Implementation cancelled';
export const issueLandedBeforePublicationVerified =
  'Issue landed before implementation publication was verified';
export const gitConflictReplayingTopic = 'Git reported a conflict replaying the pinned topic';
export const implementationAdmissionReleased = 'Implementation admission was released';
export const planningPausedNoModelLaunched = 'Planning is paused. No model was launched.';
export const planningDependencyFailed = 'Planning dependency failed. No implementation dispatched.';
export const modelDeadlineExceededOutstanding =
  'Model deadline exceeded. The bound advisory run remains outstanding; observe it before retrying.';
export const modelDeadlineExceededUncertainLaunch =
  'Model deadline exceeded after launch intent. Operator reconciliation is required before retrying the uncertain launch.';
export const modelDeadlineExceededNoProposal =
  'Model deadline exceeded. No validated proposal is available; no implementation was dispatched.';
export const ciFailedAfterManagedRebase = 'Applicable CI failed after a managed rebase';
export const ciPassedAfterRepairStopped = 'Applicable CI passed after the repair worker stopped';
export const ciRepairWorkerStopped = 'CI repair worker stopped';
export const ciRepairComparisonSuperseded = 'CI repair comparison was superseded';
export const ciRepairSupersededByLaterPublication =
  'CI repair was superseded by a later publication';
export const contextOnlyIssue = 'Context-only issue';
export const closedIssue = 'Closed issue';
export const untrustedAuthor = 'Untrusted author';
export const notReadyForAgent = 'Not ready for agent';
export const postponedFutureWork = 'Postponed future work';
export const specRequiresImplementationTickets = 'Spec requires implementation tickets';
export const projectStatusIsNot = (status: string) => `Project status is not ${status}`;
export const explicitBlockersNotReady = 'Explicit blockers lack verified prerequisite readiness';
export const unknownIssueInProposal = 'Unknown issue in proposal';
export const cyclicExplicitDependencies = 'Cyclic explicit dependencies';
export const duplicateIssueInProposal = 'Duplicate issue in proposal';
export const prerequisiteJobActiveOrParked = 'Prerequisite job is active or parked';
export const duplicateIncludedIssue = 'Duplicate included issue';
export const invalidIncludedIssue = 'Invalid included issue';
export const unknownIncludedIssue = 'Unknown included issue';
export const includedImplementationUnresolved = 'Included implementation is unresolved';
export const missingSemanticRationale = 'Missing semantic rationale';
export const legacyProposalNoAuthority = 'Legacy proposal has no execution authority';
export const alreadyActiveOrParked = 'Already active or parked';
export const alreadyAdmitted = 'Already admitted';
export const issueAlreadyHasAcceptedAction = 'Issue already has an accepted action';
export const mandatoryPrerequisiteOmitted = 'Mandatory prerequisite omitted from inclusion list';
export const inclusionNamesUnfinishedSelectedWork = 'Inclusion names unfinished selected work';
export const proposalExceedsMaximumSelections = 'Proposal exceeds maximum selection count';
export const notSelectedBySemanticPlanner = 'Not selected by semantic planner';
export const noAvailableSelectionCapacity = 'No available selection capacity';
export const inputsChangedGatherAndReplan =
  'Inputs changed; the previous bound planner was reconciled. Gather and replan.';
export const issueRequirementsChangedDuringPlanning = 'Issue requirements changed during planning';
export const permissionBlocked = 'Automation blocked by missing permissions. See Settings.';
export const freshAdmissionCheckRejected = (reason: string) =>
  `Fresh admission check rejected the admission: ${reason}`;
