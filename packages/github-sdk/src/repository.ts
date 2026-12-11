import { z } from 'zod';

/**
 * Selects every scalar and enum field of GitHub's `Repository`, its owner, and its default branch
 * with the object at its tip. `tempCloneToken` is left out because it is a credential.
 */
export const readRepositoryDocument = `query ReadRepository($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    allowUpdateBranch
    archivedAt
    autoMergeAllowed
    createdAt
    databaseId
    defaultBranchRef {
      id
      name
      prefix
      target {
        __typename
        id
        oid
        abbreviatedOid
        commitUrl
        commitResourcePath
      }
    }
    deleteBranchOnMerge
    description
    descriptionHTML
    diskUsage
    forkCount
    forkingAllowed
    fullDatabaseId
    hasDiscussionsEnabled
    hasIssuesEnabled
    hasProjectsEnabled
    hasPullRequestsEnabled
    hasSponsorshipsEnabled
    hasVulnerabilityAlertsEnabled
    hasWikiEnabled
    homepageUrl
    id
    isArchived
    isBlankIssuesEnabled
    isDisabled
    isEmpty
    isFork
    isInOrganization
    isLocked
    isMirror
    isPrivate
    isSecurityPolicyEnabled
    isTemplate
    isUserConfigurationRepository
    issueCreationPolicy
    lockReason
    mergeCommitAllowed
    mergeCommitMessage
    mergeCommitTitle
    mirrorUrl
    name
    nameWithOwner
    openGraphImageUrl
    owner {
      __typename
      id
      login
      url
      avatarUrl
      resourcePath
    }
    projectsResourcePath
    projectsUrl
    pullRequestCreationPolicy
    pushedAt
    rebaseMergeAllowed
    resourcePath
    securityPolicyUrl
    shortDescriptionHTML
    squashMergeAllowed
    squashMergeCommitMessage
    squashMergeCommitTitle
    sshUrl
    stargazerCount
    updatedAt
    url
    usesCustomOpenGraphImage
    viewerCanAdminister
    viewerCanCreateIssues
    viewerCanSeeIssueFields
    viewerCanSubscribe
    viewerCanUpdateTopics
    viewerDefaultCommitEmail
    viewerDefaultMergeMethod
    viewerHasStarred
    viewerPermission
    viewerPossibleCommitEmails
    viewerSubscription
    visibility
    webCommitSignoffRequired
  }
  rateLimit {
    cost
  }
}`;

const count = z.number().int().nonnegative().safe();
const creationPolicy = z.enum(['ALL', 'COLLABORATORS_ONLY']);

const gitObject = z.object({
  __typename: z.string(),
  id: z.string(),
  oid: z.string(),
  abbreviatedOid: z.string(),
  commitUrl: z.string(),
  commitResourcePath: z.string(),
});

const ref = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  target: gitObject.nullable(),
});

const repositoryOwner = z.object({
  __typename: z.string(),
  id: z.string(),
  login: z.string(),
  url: z.string(),
  avatarUrl: z.string(),
  resourcePath: z.string(),
});

export const repositorySchema = z.object({
  allowUpdateBranch: z.boolean(),
  archivedAt: z.string().nullable(),
  autoMergeAllowed: z.boolean(),
  createdAt: z.string(),
  databaseId: count.nullable(),
  defaultBranchRef: ref.nullable(),
  deleteBranchOnMerge: z.boolean(),
  description: z.string().nullable(),
  descriptionHTML: z.string(),
  diskUsage: count.nullable(),
  forkCount: count,
  forkingAllowed: z.boolean(),
  fullDatabaseId: z.string().nullable(),
  hasDiscussionsEnabled: z.boolean(),
  hasIssuesEnabled: z.boolean(),
  hasProjectsEnabled: z.boolean(),
  hasPullRequestsEnabled: z.boolean(),
  hasSponsorshipsEnabled: z.boolean(),
  hasVulnerabilityAlertsEnabled: z.boolean(),
  hasWikiEnabled: z.boolean(),
  homepageUrl: z.string().nullable(),
  id: z.string(),
  isArchived: z.boolean(),
  isBlankIssuesEnabled: z.boolean(),
  isDisabled: z.boolean(),
  isEmpty: z.boolean(),
  isFork: z.boolean(),
  isInOrganization: z.boolean(),
  isLocked: z.boolean(),
  isMirror: z.boolean(),
  isPrivate: z.boolean(),
  isSecurityPolicyEnabled: z.boolean().nullable(),
  isTemplate: z.boolean(),
  isUserConfigurationRepository: z.boolean(),
  issueCreationPolicy: creationPolicy.nullable(),
  lockReason: z
    .enum([
      'MOVING',
      'BILLING',
      'RENAME',
      'MIGRATING',
      'TRADE_RESTRICTION',
      'TRANSFERRING_OWNERSHIP',
    ])
    .nullable(),
  mergeCommitAllowed: z.boolean(),
  mergeCommitMessage: z.enum(['PR_TITLE', 'PR_BODY', 'BLANK']),
  mergeCommitTitle: z.enum(['PR_TITLE', 'MERGE_MESSAGE']),
  mirrorUrl: z.string().nullable(),
  name: z.string(),
  nameWithOwner: z.string(),
  openGraphImageUrl: z.string(),
  owner: repositoryOwner,
  projectsResourcePath: z.string(),
  projectsUrl: z.string(),
  pullRequestCreationPolicy: creationPolicy.nullable(),
  pushedAt: z.string().nullable(),
  rebaseMergeAllowed: z.boolean(),
  resourcePath: z.string(),
  securityPolicyUrl: z.string().nullable(),
  shortDescriptionHTML: z.string(),
  squashMergeAllowed: z.boolean(),
  squashMergeCommitMessage: z.enum(['PR_BODY', 'COMMIT_MESSAGES', 'BLANK']),
  squashMergeCommitTitle: z.enum(['PR_TITLE', 'COMMIT_OR_PR_TITLE']),
  sshUrl: z.string(),
  stargazerCount: count,
  updatedAt: z.string(),
  url: z.string(),
  usesCustomOpenGraphImage: z.boolean(),
  viewerCanAdminister: z.boolean(),
  viewerCanCreateIssues: z.boolean(),
  viewerCanSeeIssueFields: z.boolean(),
  viewerCanSubscribe: z.boolean(),
  viewerCanUpdateTopics: z.boolean(),
  viewerDefaultCommitEmail: z.string().nullable(),
  viewerDefaultMergeMethod: z.enum(['MERGE', 'SQUASH', 'REBASE']),
  viewerHasStarred: z.boolean(),
  viewerPermission: z.enum(['ADMIN', 'MAINTAIN', 'WRITE', 'MODERATE', 'TRIAGE', 'READ']).nullable(),
  viewerPossibleCommitEmails: z.array(z.string()).nullable(),
  viewerSubscription: z.enum(['UNSUBSCRIBED', 'SUBSCRIBED', 'IGNORED']).nullable(),
  visibility: z.enum(['PRIVATE', 'PUBLIC', 'INTERNAL']),
  webCommitSignoffRequired: z.boolean(),
});

export const readRepositoryData = z
  .object({ repository: repositorySchema })
  .transform((data) => data.repository);

/** Field names and values follow GitHub's GraphQL `Repository` object. */
export type Repository = z.infer<typeof repositorySchema>;
