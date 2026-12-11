import { buildSchema } from 'graphql';

/** The part of GitHub's GraphQL schema the model can answer; anything else fails validation. */
export const schema = buildSchema(`
  scalar BigInt
  scalar DateTime
  scalar GitObjectID
  scalar GitSSHRemote
  scalar HTML
  scalar URI

  enum IssueCreationPolicy { ALL COLLABORATORS_ONLY }
  enum MergeCommitMessage { PR_TITLE PR_BODY BLANK }
  enum MergeCommitTitle { PR_TITLE MERGE_MESSAGE }
  enum PullRequestCreationPolicy { ALL COLLABORATORS_ONLY }
  enum PullRequestMergeMethod { MERGE SQUASH REBASE }
  enum RepositoryLockReason {
    MOVING BILLING RENAME MIGRATING TRADE_RESTRICTION TRANSFERRING_OWNERSHIP
  }
  enum RepositoryPermission { ADMIN MAINTAIN WRITE MODERATE TRIAGE READ }
  enum RepositoryVisibility { PRIVATE PUBLIC INTERNAL }
  enum SquashMergeCommitMessage { PR_BODY COMMIT_MESSAGES BLANK }
  enum SquashMergeCommitTitle { PR_TITLE COMMIT_OR_PR_TITLE }
  enum SubscriptionState { UNSUBSCRIBED SUBSCRIBED IGNORED }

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

  type User implements RepositoryOwner {
    avatarUrl: URI!
    id: ID!
    login: String!
    resourcePath: URI!
    url: URI!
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
    issueCreationPolicy: IssueCreationPolicy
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
