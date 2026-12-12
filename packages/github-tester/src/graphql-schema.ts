import { buildSchema } from 'graphql';

/** The part of GitHub's GraphQL schema the model can answer; anything else fails validation. */
export const schema = buildSchema(`
  scalar BigInt
  scalar Date
  scalar DateTime
  scalar GitObjectID
  scalar GitSSHRemote
  scalar GitTimestamp
  scalar HTML
  scalar URI

  enum CheckConclusionState {
    ACTION_REQUIRED TIMED_OUT CANCELLED FAILURE SUCCESS NEUTRAL SKIPPED STARTUP_FAILURE STALE
  }
  enum CheckStatusState { REQUESTED QUEUED IN_PROGRESS COMPLETED WAITING PENDING }
  enum CommentAuthorAssociation {
    MEMBER OWNER MANNEQUIN COLLABORATOR CONTRIBUTOR FIRST_TIME_CONTRIBUTOR FIRST_TIMER NONE
  }
  enum CopilotCodeReviewEffort { LITE BALANCED MAX ADAPTIVE }
  enum CommentCannotUpdateReason {
    ARCHIVED INSUFFICIENT_ACCESS LOCKED LOGIN_REQUIRED MAINTENANCE VERIFIED_EMAIL_REQUIRED DENIED
  }
  enum GitSignatureState {
    VALID INVALID MALFORMED_SIG UNKNOWN_KEY BAD_EMAIL UNVERIFIED_EMAIL NO_USER UNKNOWN_SIG_TYPE
    UNSIGNED GPGVERIFY_UNAVAILABLE GPGVERIFY_ERROR NOT_SIGNING_KEY EXPIRED_KEY OCSP_PENDING
    OCSP_ERROR BAD_CERT OCSP_REVOKED
  }
  enum IssueCreationPolicy { ALL COLLABORATORS_ONLY }
  enum IssueOrderField { CREATED_AT }
  enum IssueState { OPEN CLOSED }
  enum IssueStateReason { REOPENED NOT_PLANNED COMPLETED DUPLICATE }
  enum IssueTimelineItemsItemType { CROSS_REFERENCED_EVENT }
  enum LockReason { OFF_TOPIC TOO_HEATED RESOLVED SPAM }
  enum MergeCommitMessage { PR_TITLE PR_BODY BLANK }
  enum MergeStateStatus { DIRTY UNKNOWN BLOCKED BEHIND DRAFT UNSTABLE HAS_HOOKS CLEAN }
  enum MergeableState { MERGEABLE CONFLICTING UNKNOWN }
  enum OrderDirection { ASC }
  enum MergeCommitTitle { PR_TITLE MERGE_MESSAGE }
  enum PullRequestCreationPolicy { ALL COLLABORATORS_ONLY }
  enum ProjectV2FieldType {
    ASSIGNEES LINKED_PULL_REQUESTS REVIEWERS LABELS MILESTONE REPOSITORY TITLE TEXT SINGLE_SELECT
    MULTI_SELECT NUMBER DATE ITERATION TRACKS TRACKED_BY ISSUE_TYPE PARENT_ISSUE
    SUB_ISSUES_PROGRESS CREATED UPDATED CLOSED
  }
  enum ProjectV2ItemArchivedState { ARCHIVED NOT_ARCHIVED }
  enum ProjectV2ItemType { ISSUE PULL_REQUEST DRAFT_ISSUE REDACTED }
  enum ProjectV2SingleSelectFieldOptionColor { GRAY BLUE GREEN YELLOW ORANGE RED PINK PURPLE }
  enum PullRequestMergeMethod { MERGE SQUASH REBASE }
  enum PullRequestOrderField { CREATED_AT }
  enum PullRequestReviewDecision { CHANGES_REQUESTED APPROVED REVIEW_REQUIRED }
  enum PullRequestReviewState { PENDING COMMENTED APPROVED CHANGES_REQUESTED DISMISSED }
  enum PullRequestTimelineItemsItemType {
    BASE_REF_CHANGED_EVENT BASE_REF_DELETED_EVENT BASE_REF_FORCE_PUSHED_EVENT
  }
  enum PullRequestState { OPEN CLOSED MERGED }
  enum RepositoryLockReason {
    MOVING BILLING RENAME MIGRATING TRADE_RESTRICTION TRANSFERRING_OWNERSHIP
  }
  enum RepositoryPermission { ADMIN MAINTAIN WRITE MODERATE TRIAGE READ }
  enum RepositoryVisibility { PRIVATE PUBLIC INTERNAL }
  enum SquashMergeCommitMessage { PR_BODY COMMIT_MESSAGES BLANK }
  enum SquashMergeCommitTitle { PR_TITLE COMMIT_OR_PR_TITLE }
  enum StatusState { EXPECTED ERROR FAILURE PENDING SUCCESS }
  enum SubscriptionState { UNSUBSCRIBED SUBSCRIBED IGNORED }
  enum ThreadSubscriptionFormAction { NONE SUBSCRIBE UNSUBSCRIBE }
  enum ThreadSubscriptionState {
    UNAVAILABLE DISABLED IGNORING_LIST SUBSCRIBED_TO_THREAD_EVENTS IGNORING_THREAD
    SUBSCRIBED_TO_LIST SUBSCRIBED_TO_THREAD_TYPE SUBSCRIBED_TO_THREAD NONE
  }

  interface Node {
    id: ID!
  }

  interface Actor {
    avatarUrl: URI!
    login: String!
    resourcePath: URI!
    url: URI!
  }

  interface ProjectV2Owner {
    id: ID!
    projectV2(number: Int!): ProjectV2
  }

  type PageInfo {
    endCursor: String
    hasNextPage: Boolean!
  }

  input IssueOrder {
    direction: OrderDirection!
    field: IssueOrderField!
  }

  input PullRequestOrder {
    direction: OrderDirection!
    field: PullRequestOrderField!
  }

  interface GitObject {
    abbreviatedOid: String!
    commitResourcePath: URI!
    commitUrl: URI!
    id: ID!
    oid: GitObjectID!
  }

  type Commit implements GitObject {
    abbreviatedOid: String!
    additions: Int!
    author: GitActor
    authoredByCommitter: Boolean!
    authoredDate: DateTime!
    changedFilesIfAvailable: Int
    commitResourcePath: URI!
    commitUrl: URI!
    committedDate: DateTime!
    committedViaWeb: Boolean!
    committer: GitActor
    deletions: Int!
    id: ID!
    message: String!
    messageBody: String!
    messageBodyHTML: HTML!
    messageHeadline: String!
    messageHeadlineHTML: HTML!
    oid: GitObjectID!
    parents(first: Int): CommitConnection!
    resourcePath: URI!
    signature: GitSignature
    treeResourcePath: URI!
    treeUrl: URI!
    url: URI!
    viewerCanSubscribe: Boolean!
    viewerSubscription: SubscriptionState
  }

  type CommitConnection {
    nodes: [Commit]
    pageInfo: PageInfo!
    totalCount: Int!
  }

  type GitActor {
    avatarUrl: URI!
    date: GitTimestamp
    email: String
    name: String
    user: User
  }

  interface GitSignature {
    email: String!
    isValid: Boolean!
    payload: String!
    signature: String!
    signer: User
    state: GitSignatureState!
    verifiedAt: DateTime
    wasSignedByGitHub: Boolean!
  }

  type GpgSignature implements GitSignature {
    email: String!
    isValid: Boolean!
    payload: String!
    signature: String!
    signer: User
    state: GitSignatureState!
    verifiedAt: DateTime
    wasSignedByGitHub: Boolean!
  }

  type Ref {
    id: ID!
    name: String!
    prefix: String!
    target: GitObject
  }

  interface RepositoryOwner {
    avatarUrl: URI!
    id: ID!
    login: String!
    resourcePath: URI!
    url: URI!
  }

  type User implements Actor & Node & ProjectV2Owner & RepositoryOwner {
    avatarUrl: URI!
    id: ID!
    login: String!
    name: String
    projectV2(number: Int!): ProjectV2
    resourcePath: URI!
    url: URI!
  }

  type Organization implements Actor & Node & ProjectV2Owner & RepositoryOwner {
    avatarUrl: URI!
    id: ID!
    login: String!
    projectV2(number: Int!): ProjectV2
    resourcePath: URI!
    url: URI!
  }

  type Bot implements Actor & Node {
    avatarUrl: URI!
    id: ID!
    login: String!
    resourcePath: URI!
    url: URI!
  }

  type Mannequin implements Actor & Node {
    avatarUrl: URI!
    id: ID!
    login: String!
    name: String
    resourcePath: URI!
    url: URI!
  }

  type Team implements Node {
    combinedSlug: String!
    id: ID!
    name: String!
    resourcePath: URI!
    slug: String!
    url: URI!
  }

  type UserConnection {
    nodes: [User]
    pageInfo: PageInfo!
  }

  type Label implements Node {
    color: String!
    createdAt: DateTime
    description: String
    id: ID!
    isDefault: Boolean!
    name: String!
    resourcePath: URI!
    updatedAt: DateTime
    url: URI!
  }

  type LabelConnection {
    nodes: [Label]
    pageInfo: PageInfo!
  }

  union RequestedReviewer = Bot | Mannequin | Team | User

  type ReviewRequest implements Node {
    asCodeOwner: Boolean!
    databaseId: Int
    id: ID!
    requestedReviewer: RequestedReviewer
  }

  type ReviewRequestConnection {
    nodes: [ReviewRequest]
    pageInfo: PageInfo!
  }

  type PullRequestReview implements Node {
    author: Actor
    authorAssociation: CommentAuthorAssociation!
    authorCanPushToRepository: Boolean!
    body: String!
    bodyHTML: HTML!
    bodyText: String!
    commit: Commit
    copilotCodeReviewEffort: CopilotCodeReviewEffort
    createdAt: DateTime!
    createdViaEmail: Boolean!
    fullDatabaseId: BigInt
    id: ID!
    includesCreatedEdit: Boolean!
    isCopilotCodeReview: Boolean!
    isMinimized: Boolean!
    lastEditedAt: DateTime
    minimizedReason: String
    publishedAt: DateTime
    resourcePath: URI!
    state: PullRequestReviewState!
    submittedAt: DateTime
    updatedAt: DateTime!
    url: URI!
    viewerCanDelete: Boolean!
    viewerCanMinimize: Boolean!
    viewerCanReact: Boolean!
    viewerCanUnminimize: Boolean!
    viewerCanUpdate: Boolean!
    viewerCannotUpdateReasons: [CommentCannotUpdateReason!]!
    viewerDidAuthor: Boolean!
  }

  type PullRequestReviewConnection {
    nodes: [PullRequestReview]
    pageInfo: PageInfo!
  }

  type BaseRefChangedEvent implements Node {
    actor: Actor
    createdAt: DateTime!
    currentRefName: String!
    databaseId: Int
    id: ID!
    previousRefName: String!
  }

  type BaseRefDeletedEvent implements Node {
    actor: Actor
    baseRefName: String
    createdAt: DateTime!
    id: ID!
  }

  type BaseRefForcePushedEvent implements Node {
    actor: Actor
    afterCommit: Commit
    beforeCommit: Commit
    createdAt: DateTime!
    id: ID!
    ref: Ref
  }

  union PullRequestTimelineItems =
    | BaseRefChangedEvent
    | BaseRefDeletedEvent
    | BaseRefForcePushedEvent

  type PullRequestTimelineItemsConnection {
    nodes: [PullRequestTimelineItems]
    pageInfo: PageInfo!
  }

  type CheckRun implements Node {
    completedAt: DateTime
    conclusion: CheckConclusionState
    databaseId: Int
    detailsUrl: URI
    externalId: String
    id: ID!
    isRequired(pullRequestNumber: Int): Boolean!
    name: String!
    permalink: URI!
    resourcePath: URI!
    startedAt: DateTime
    status: CheckStatusState!
    summary: String
    text: String
    title: String
    url: URI!
  }

  type StatusContext implements Node {
    avatarUrl: URI
    context: String!
    createdAt: DateTime!
    description: String
    id: ID!
    isRequired(pullRequestNumber: Int): Boolean!
    state: StatusState!
    targetUrl: URI
    updatedAt: DateTime!
  }

  union StatusCheckRollupContext = CheckRun | StatusContext

  type StatusCheckRollupContextConnection {
    nodes: [StatusCheckRollupContext]
    pageInfo: PageInfo!
  }

  type StatusCheckRollup implements Node {
    commit: Commit
    contexts(first: Int): StatusCheckRollupContextConnection!
    id: ID!
    state: StatusState!
  }

  type PullRequest implements Node {
    activeLockReason: LockReason
    additions: Int!
    author: Actor
    authorAssociation: CommentAuthorAssociation!
    baseRef: Ref
    baseRefName: String!
    baseRefOid: GitObjectID!
    body: String!
    bodyHTML: HTML!
    bodyText: String!
    canBeRebased: Boolean!
    changedFiles: Int!
    checksResourcePath: URI!
    checksUrl: URI!
    closed: Boolean!
    closedAt: DateTime
    closingIssuesReferences(first: Int): IssueConnection
    createdAt: DateTime!
    createdViaEmail: Boolean!
    deletions: Int!
    fullDatabaseId: BigInt
    headRef: Ref
    headRefName: String!
    headRefOid: GitObjectID!
    id: ID!
    includesCreatedEdit: Boolean!
    isArchived: Boolean!
    isCrossRepository: Boolean!
    isDraft: Boolean!
    isInMergeQueue: Boolean!
    isMergeQueueEnabled: Boolean!
    isReadByViewer: Boolean
    labels(first: Int): LabelConnection
    lastEditedAt: DateTime
    locked: Boolean!
    maintainerCanModify: Boolean!
    mergeCommit: Commit
    mergeStateStatus: MergeStateStatus!
    mergeable: MergeableState!
    merged: Boolean!
    mergedAt: DateTime
    mergedBy: Actor
    number: Int!
    permalink: URI!
    publishedAt: DateTime
    repository: Repository!
    resourcePath: URI!
    revertResourcePath: URI!
    revertUrl: URI!
    reviewDecision: PullRequestReviewDecision
    reviewRequests(first: Int): ReviewRequestConnection
    reviews(first: Int): PullRequestReviewConnection
    state: PullRequestState!
    statusCheckRollup: StatusCheckRollup
    timelineItems(
      first: Int
      itemTypes: [PullRequestTimelineItemsItemType!]
    ): PullRequestTimelineItemsConnection!
    title: String!
    titleHTML: HTML!
    totalCommentsCount: Int
    updatedAt: DateTime!
    url: URI!
    viewerCanApplySuggestion: Boolean!
    viewerCanAssign: Boolean!
    viewerCanClose: Boolean!
    viewerCanDeleteHeadRef: Boolean!
    viewerCanDisableAgentMerge: Boolean
    viewerCanDisableAutoMerge: Boolean!
    viewerCanEditFiles: Boolean!
    viewerCanEnableAgentMerge: Boolean
    viewerCanEnableAutoMerge: Boolean!
    viewerCanLabel: Boolean!
    viewerCanMergeAsAdmin: Boolean!
    viewerCanReact: Boolean!
    viewerCanReopen: Boolean!
    viewerCanSeeAgentMerge: Boolean
    viewerCanSubscribe: Boolean!
    viewerCanUpdate: Boolean!
    viewerCanUpdateBranch: Boolean!
    viewerCannotUpdateReasons: [CommentCannotUpdateReason!]!
    viewerDidAuthor: Boolean!
    viewerMergeBodyText: String!
    viewerMergeHeadlineText: String!
    viewerSubscription: SubscriptionState
  }

  type PullRequestConnection {
    nodes: [PullRequest]
    pageInfo: PageInfo!
    totalCount: Int!
  }

  union ReferencedSubject = Issue | PullRequest

  type CrossReferencedEvent implements Node {
    actor: Actor
    createdAt: DateTime!
    id: ID!
    isCrossRepository: Boolean!
    referencedAt: DateTime!
    resourcePath: URI!
    source: ReferencedSubject!
    url: URI!
    willCloseTarget: Boolean!
  }

  union IssueTimelineItems = CrossReferencedEvent

  type IssueTimelineItemsConnection {
    nodes: [IssueTimelineItems]
    pageInfo: PageInfo!
  }

  type IssueCommentConnection {
    totalCount: Int!
  }

  type ProjectV2 implements Node {
    closed: Boolean!
    closedAt: DateTime
    createdAt: DateTime!
    creator: Actor
    fields(first: Int): ProjectV2FieldConfigurationConnection!
    fullDatabaseId: BigInt
    id: ID!
    items(
      first: Int
      after: String
      query: String
      archivedStates: [ProjectV2ItemArchivedState!]
    ): ProjectV2ItemConnection!
    number: Int!
    owner: ProjectV2Owner!
    public: Boolean!
    readme: String
    resourcePath: URI!
    shortDescription: String
    template: Boolean!
    title: String!
    updatedAt: DateTime!
    url: URI!
    viewerCanClose: Boolean!
    viewerCanReopen: Boolean!
    viewerCanUpdate: Boolean!
  }

  interface ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2Field implements ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2IterationFieldIteration {
    duration: Int!
    id: String!
    startDate: Date!
    title: String!
    titleHTML: String!
  }

  type ProjectV2IterationFieldConfiguration {
    completedIterations: [ProjectV2IterationFieldIteration!]!
    duration: Int!
    iterations: [ProjectV2IterationFieldIteration!]!
    startDay: Int!
  }

  type ProjectV2IterationField implements ProjectV2FieldCommon {
    configuration: ProjectV2IterationFieldConfiguration!
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2SingleSelectFieldOption {
    color: ProjectV2SingleSelectFieldOptionColor!
    description: String!
    descriptionHTML: String!
    id: String!
    name: String!
    nameHTML: String!
  }

  type ProjectV2SingleSelectField implements ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    options: [ProjectV2SingleSelectFieldOption!]!
    updatedAt: DateTime!
  }

  union ProjectV2FieldConfiguration =
    | ProjectV2Field
    | ProjectV2IterationField
    | ProjectV2SingleSelectField

  type ProjectV2FieldConfigurationConnection {
    nodes: [ProjectV2FieldConfiguration]
    pageInfo: PageInfo!
  }

  interface ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldDateValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    date: Date
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldIterationValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    duration: Int!
    field: ProjectV2FieldConfiguration!
    id: ID!
    iterationId: String!
    startDate: Date!
    title: String!
    titleHTML: String!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldNumberValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    number: Float
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldSingleSelectValue implements ProjectV2ItemFieldValueCommon {
    color: ProjectV2SingleSelectFieldOptionColor!
    createdAt: DateTime!
    databaseId: Int
    description: String
    descriptionHTML: String
    field: ProjectV2FieldConfiguration!
    id: ID!
    name: String
    nameHTML: String
    optionId: String
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldTextValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    text: String
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldLabelValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldMilestoneValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldPullRequestValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldRepositoryValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldReviewerValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldUserValue {
    field: ProjectV2FieldConfiguration!
  }

  union ProjectV2ItemFieldValue =
    | ProjectV2ItemFieldDateValue
    | ProjectV2ItemFieldIterationValue
    | ProjectV2ItemFieldLabelValue
    | ProjectV2ItemFieldMilestoneValue
    | ProjectV2ItemFieldNumberValue
    | ProjectV2ItemFieldPullRequestValue
    | ProjectV2ItemFieldRepositoryValue
    | ProjectV2ItemFieldReviewerValue
    | ProjectV2ItemFieldSingleSelectValue
    | ProjectV2ItemFieldTextValue
    | ProjectV2ItemFieldUserValue

  type ProjectV2ItemFieldValueConnection {
    nodes: [ProjectV2ItemFieldValue]
    pageInfo: PageInfo!
  }

  type DraftIssue implements Node {
    body: String!
    bodyHTML: HTML!
    bodyText: String!
    createdAt: DateTime!
    creator: Actor
    id: ID!
    title: String!
    updatedAt: DateTime!
  }

  union ProjectV2ItemContent = DraftIssue | Issue | PullRequest

  type ProjectV2Item implements Node {
    content: ProjectV2ItemContent
    createdAt: DateTime!
    creator: Actor
    fieldValueByName(name: String!): ProjectV2ItemFieldValue
    fieldValues(first: Int): ProjectV2ItemFieldValueConnection!
    fullDatabaseId: BigInt
    id: ID!
    isArchived: Boolean!
    project: ProjectV2!
    type: ProjectV2ItemType!
    updatedAt: DateTime!
  }

  type ProjectV2ItemConnection {
    nodes: [ProjectV2Item]
    pageInfo: PageInfo!
    totalCount: Int!
  }

  type IssueConnection {
    nodes: [Issue]
    pageInfo: PageInfo!
    totalCount: Int!
  }

  type Issue implements Node {
    activeLockReason: LockReason
    assignees(first: Int): UserConnection!
    author: Actor
    authorAssociation: CommentAuthorAssociation!
    blockedBy(first: Int): IssueConnection!
    body: String!
    bodyHTML: HTML!
    bodyResourcePath: URI!
    bodyText: String!
    bodyUrl: URI!
    closed: Boolean!
    closedAt: DateTime
    closedByPullRequestsReferences(first: Int, includeClosedPrs: Boolean): PullRequestConnection
    comments: IssueCommentConnection!
    createdAt: DateTime!
    createdViaEmail: Boolean!
    databaseId: Int
    fullDatabaseId: BigInt
    id: ID!
    includesCreatedEdit: Boolean!
    isPinned: Boolean
    isReadByViewer: Boolean
    labels(first: Int): LabelConnection
    lastEditedAt: DateTime
    locked: Boolean!
    number: Int!
    parent: Issue
    projectItems(first: Int): ProjectV2ItemConnection
    publishedAt: DateTime
    repository: Repository!
    resourcePath: URI!
    state: IssueState!
    stateReason: IssueStateReason
    timelineItems(
      first: Int
      itemTypes: [IssueTimelineItemsItemType!]
    ): IssueTimelineItemsConnection!
    title: String!
    titleHTML: String!
    trackedIssuesCount: Int!
    updatedAt: DateTime!
    url: URI!
    viewerCanAssign: Boolean!
    viewerCanClose: Boolean!
    viewerCanDelete: Boolean!
    viewerCanLabel: Boolean!
    viewerCanReact: Boolean!
    viewerCanReopen: Boolean!
    viewerCanSetFields: Boolean
    viewerCanSetMilestone: Boolean!
    viewerCanSetStatus: Boolean!
    viewerCanSubscribe: Boolean!
    viewerCanType: Boolean
    viewerCanUpdate: Boolean!
    viewerCanUpdateMetadata: Boolean
    viewerCannotUpdateReasons: [CommentCannotUpdateReason!]!
    viewerDidAuthor: Boolean!
    viewerSubscription: SubscriptionState
    viewerThreadSubscriptionFormAction: ThreadSubscriptionFormAction
    viewerThreadSubscriptionStatus: ThreadSubscriptionState
  }

  type Repository {
    allowUpdateBranch: Boolean!
    archivedAt: DateTime
    autoMergeAllowed: Boolean!
    createdAt: DateTime!
    databaseId: Int
    defaultBranchRef: Ref
    deleteBranchOnMerge: Boolean!
    description: String
    descriptionHTML: HTML!
    diskUsage: Int
    forkCount: Int!
    forkingAllowed: Boolean!
    fullDatabaseId: BigInt
    hasDiscussionsEnabled: Boolean!
    hasIssuesEnabled: Boolean!
    hasProjectsEnabled: Boolean!
    hasPullRequestsEnabled: Boolean!
    hasSponsorshipsEnabled: Boolean!
    hasVulnerabilityAlertsEnabled: Boolean!
    hasWikiEnabled: Boolean!
    homepageUrl: URI
    id: ID!
    isArchived: Boolean!
    isBlankIssuesEnabled: Boolean!
    isDisabled: Boolean!
    isEmpty: Boolean!
    isFork: Boolean!
    isInOrganization: Boolean!
    isLocked: Boolean!
    isMirror: Boolean!
    isPrivate: Boolean!
    isSecurityPolicyEnabled: Boolean
    isTemplate: Boolean!
    isUserConfigurationRepository: Boolean!
    issue(number: Int!): Issue
    issueCreationPolicy: IssueCreationPolicy
    issues(
      after: String
      first: Int
      orderBy: IssueOrder
      states: [IssueState!]
    ): IssueConnection!
    lockReason: RepositoryLockReason
    mergeCommitAllowed: Boolean!
    mergeCommitMessage: MergeCommitMessage!
    mergeCommitTitle: MergeCommitTitle!
    mirrorUrl: URI
    name: String!
    nameWithOwner: String!
    openGraphImageUrl: URI!
    owner: RepositoryOwner!
    projectsResourcePath: URI!
    projectsUrl: URI!
    pullRequest(number: Int!): PullRequest
    pullRequestCreationPolicy: PullRequestCreationPolicy
    pullRequests(
      after: String
      baseRefName: String
      first: Int
      headRefName: String
      orderBy: PullRequestOrder
      states: [PullRequestState!]
    ): PullRequestConnection!
    pushedAt: DateTime
    rebaseMergeAllowed: Boolean!
    ref(qualifiedName: String!): Ref
    resourcePath: URI!
    securityPolicyUrl: URI
    shortDescriptionHTML: HTML!
    squashMergeAllowed: Boolean!
    squashMergeCommitMessage: SquashMergeCommitMessage!
    squashMergeCommitTitle: SquashMergeCommitTitle!
    sshUrl: GitSSHRemote!
    stargazerCount: Int!
    updatedAt: DateTime!
    url: URI!
    usesCustomOpenGraphImage: Boolean!
    viewerCanAdminister: Boolean!
    viewerCanCreateIssues: Boolean!
    viewerCanSeeIssueFields: Boolean!
    viewerCanSubscribe: Boolean!
    viewerCanUpdateTopics: Boolean!
    viewerDefaultCommitEmail: String
    viewerDefaultMergeMethod: PullRequestMergeMethod!
    viewerHasStarred: Boolean!
    viewerPermission: RepositoryPermission
    viewerPossibleCommitEmails: [String!]
    viewerSubscription: SubscriptionState
    visibility: RepositoryVisibility!
    webCommitSignoffRequired: Boolean!
  }

  type RateLimit {
    cost: Int!
  }

  type Query {
    node(id: ID!): Node
    rateLimit: RateLimit
    repository(owner: String!, name: String!): Repository
    repositoryOwner(login: String!): RepositoryOwner
  }
`);
