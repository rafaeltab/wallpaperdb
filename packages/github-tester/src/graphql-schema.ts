import { buildSchema } from 'graphql';

/** The part of GitHub's GraphQL schema the model can answer; anything else fails validation. */
export const schema = buildSchema(`
  scalar BigInt
  scalar Date
  scalar DateTime
  scalar GitObjectID
  scalar GitSSHRemote
  scalar HTML
  scalar URI

  enum CommentAuthorAssociation {
    MEMBER OWNER MANNEQUIN COLLABORATOR CONTRIBUTOR FIRST_TIME_CONTRIBUTOR FIRST_TIMER NONE
  }
  enum CommentCannotUpdateReason {
    ARCHIVED INSUFFICIENT_ACCESS LOCKED LOGIN_REQUIRED MAINTENANCE VERIFIED_EMAIL_REQUIRED DENIED
  }
  enum IssueCreationPolicy { ALL COLLABORATORS_ONLY }
  enum IssueOrderField { CREATED_AT }
  enum IssueState { OPEN CLOSED }
  enum IssueStateReason { REOPENED NOT_PLANNED COMPLETED DUPLICATE }
  enum IssueTimelineItemsItemType { CROSS_REFERENCED_EVENT }
  enum LockReason { OFF_TOPIC TOO_HEATED RESOLVED SPAM }
  enum MergeCommitMessage { PR_TITLE PR_BODY BLANK }
  enum OrderDirection { ASC }
  enum MergeCommitTitle { PR_TITLE MERGE_MESSAGE }
  enum PullRequestCreationPolicy { ALL COLLABORATORS_ONLY }
  enum ProjectV2FieldType {
    ASSIGNEES LINKED_PULL_REQUESTS REVIEWERS LABELS MILESTONE REPOSITORY TITLE TEXT SINGLE_SELECT
    MULTI_SELECT NUMBER DATE ITERATION TRACKS TRACKED_BY ISSUE_TYPE PARENT_ISSUE
    SUB_ISSUES_PROGRESS CREATED UPDATED CLOSED
  }
  enum ProjectV2ItemType { ISSUE PULL_REQUEST DRAFT_ISSUE REDACTED }
  enum ProjectV2SingleSelectFieldOptionColor { GRAY BLUE GREEN YELLOW ORANGE RED PINK PURPLE }
  enum PullRequestMergeMethod { MERGE SQUASH REBASE }
  enum PullRequestState { OPEN CLOSED MERGED }
  enum RepositoryLockReason {
    MOVING BILLING RENAME MIGRATING TRADE_RESTRICTION TRANSFERRING_OWNERSHIP
  }
  enum RepositoryPermission { ADMIN MAINTAIN WRITE MODERATE TRIAGE READ }
  enum RepositoryVisibility { PRIVATE PUBLIC INTERNAL }
  enum SquashMergeCommitMessage { PR_BODY COMMIT_MESSAGES BLANK }
  enum SquashMergeCommitTitle { PR_TITLE COMMIT_OR_PR_TITLE }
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
  }

  type PageInfo {
    endCursor: String
    hasNextPage: Boolean!
  }

  input IssueOrder {
    direction: OrderDirection!
    field: IssueOrderField!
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
    commitResourcePath: URI!
    commitUrl: URI!
    id: ID!
    oid: GitObjectID!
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
    resourcePath: URI!
    url: URI!
  }

  type Organization implements Actor & Node & ProjectV2Owner & RepositoryOwner {
    avatarUrl: URI!
    id: ID!
    login: String!
    resourcePath: URI!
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

  type PullRequest implements Node {
    id: ID!
    number: Int!
    state: PullRequestState!
    title: String!
    url: URI!
  }

  type PullRequestConnection {
    nodes: [PullRequest]
    pageInfo: PageInfo!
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
    id: ID!
    number: Int!
    owner: ProjectV2Owner!
    title: String!
    url: URI!
  }

  interface ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2Field implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2IterationField implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2SingleSelectField implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  union ProjectV2FieldConfiguration =
    | ProjectV2Field
    | ProjectV2IterationField
    | ProjectV2SingleSelectField

  type ProjectV2ItemFieldDateValue {
    createdAt: DateTime!
    databaseId: Int
    date: Date
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldIterationValue {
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

  type ProjectV2ItemFieldNumberValue {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    number: Float
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldSingleSelectValue {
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

  type ProjectV2ItemFieldTextValue {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    text: String
    updatedAt: DateTime!
  }

  union ProjectV2ItemFieldValue =
    | ProjectV2ItemFieldDateValue
    | ProjectV2ItemFieldIterationValue
    | ProjectV2ItemFieldNumberValue
    | ProjectV2ItemFieldSingleSelectValue
    | ProjectV2ItemFieldTextValue

  type ProjectV2Item implements Node {
    createdAt: DateTime!
    fieldValueByName(name: String!): ProjectV2ItemFieldValue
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
    pullRequestCreationPolicy: PullRequestCreationPolicy
    pushedAt: DateTime
    rebaseMergeAllowed: Boolean!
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
    rateLimit: RateLimit
    repository(owner: String!, name: String!): Repository
  }
`);
