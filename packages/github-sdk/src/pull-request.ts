import { z } from 'zod';
import { completeConnection } from './connections.js';
import {
  actor,
  actorFragment,
  authorAssociation,
  cannotUpdateReasons,
  commit,
  commitFragment,
  issueReference,
  issueReferenceFragment,
  label,
  lockReason,
  pullRequestState,
  ref,
  refFragment,
  subscriptionState,
  user,
} from './related-objects.js';
import { count } from './scalars.js';
import { statusCheckRollup, statusCheckRollupSelection } from './status-checks.js';

/**
 * Selects every scalar and enum field of GitHub's `PullRequest` and the related objects a pull
 * request is read with. No connection is nested in another, so a query costs one point per hundred
 * connections. A team's `name` is selected under another name because GraphQL cannot hold it beside
 * a user's, which may be `null`.
 */
const pullRequestFragment = `fragment PullRequestFields on PullRequest {
  activeLockReason
  additions
  author {
    ...ActorFields
  }
  authorAssociation
  baseRef {
    ...RefFields
  }
  baseRefName
  baseRefOid
  body
  bodyHTML
  bodyText
  canBeRebased
  changedFiles
  checksResourcePath
  checksUrl
  closed
  closedAt
  closingIssuesReferences(first: 100) {
    nodes {
      ...IssueReferenceFields
    }
    pageInfo {
      hasNextPage
    }
  }
  createdAt
  createdViaEmail
  deletions
  fullDatabaseId
  headRef {
    ...RefFields
  }
  headRefName
  headRefOid
  id
  includesCreatedEdit
  isArchived
  isCrossRepository
  isDraft
  isInMergeQueue
  isMergeQueueEnabled
  isReadByViewer
  labels(first: 100) {
    nodes {
      color
      createdAt
      description
      id
      isDefault
      name
      resourcePath
      updatedAt
      url
    }
    pageInfo {
      hasNextPage
    }
  }
  lastEditedAt
  locked
  maintainerCanModify
  mergeCommit {
    ...CommitFields
  }
  mergeStateStatus
  mergeable
  merged
  mergedAt
  mergedBy {
    ...ActorFields
  }
  number
  permalink
  publishedAt
  resourcePath
  revertResourcePath
  revertUrl
  reviewDecision
  reviewRequests(first: 100) {
    nodes {
      asCodeOwner
      databaseId
      id
      requestedReviewer {
        __typename
        ... on Bot {
          avatarUrl
          id
          login
          resourcePath
          url
        }
        ... on Mannequin {
          avatarUrl
          id
          login
          name
          resourcePath
          url
        }
        ... on Team {
          combinedSlug
          id
          resourcePath
          slug
          teamName: name
          url
        }
        ... on User {
          avatarUrl
          id
          login
          name
          resourcePath
          url
        }
      }
    }
    pageInfo {
      hasNextPage
    }
  }
  reviews(first: 100) {
    nodes {
      author {
        ...ActorFields
        ... on User {
          name
        }
      }
      authorAssociation
      authorCanPushToRepository
      body
      bodyHTML
      bodyText
      commit {
        ...CommitFields
      }
      copilotCodeReviewEffort
      createdAt
      createdViaEmail
      fullDatabaseId
      id
      includesCreatedEdit
      isCopilotCodeReview
      isMinimized
      lastEditedAt
      minimizedReason
      publishedAt
      resourcePath
      state
      submittedAt
      updatedAt
      url
      viewerCanDelete
      viewerCanMinimize
      viewerCanReact
      viewerCanUnminimize
      viewerCanUpdate
      viewerCannotUpdateReasons
      viewerDidAuthor
    }
    pageInfo {
      hasNextPage
    }
  }
  state
  statusCheckRollup ${statusCheckRollupSelection}
  timelineItems(
    first: 100
    itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_DELETED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]
  ) {
    nodes {
      __typename
      ... on BaseRefChangedEvent {
        actor {
          ...ActorFields
        }
        createdAt
        currentRefName
        databaseId
        id
        previousRefName
      }
      ... on BaseRefDeletedEvent {
        actor {
          ...ActorFields
        }
        baseRefName
        createdAt
        id
      }
      ... on BaseRefForcePushedEvent {
        actor {
          ...ActorFields
        }
        afterCommit {
          ...CommitFields
        }
        beforeCommit {
          ...CommitFields
        }
        createdAt
        id
        ref {
          ...RefFields
        }
      }
    }
    pageInfo {
      hasNextPage
    }
  }
  title
  titleHTML
  totalCommentsCount
  updatedAt
  url
  viewerCanApplySuggestion
  viewerCanAssign
  viewerCanClose
  viewerCanDeleteHeadRef
  viewerCanDisableAgentMerge
  viewerCanDisableAutoMerge
  viewerCanEditFiles
  viewerCanEnableAgentMerge
  viewerCanEnableAutoMerge
  viewerCanLabel
  viewerCanMergeAsAdmin
  viewerCanReact
  viewerCanReopen
  viewerCanSeeAgentMerge
  viewerCanSubscribe
  viewerCanUpdate
  viewerCanUpdateBranch
  viewerCannotUpdateReasons
  viewerDidAuthor
  viewerMergeBodyText
  viewerMergeHeadlineText
  viewerSubscription
}`;

/** The fragments an operation that selects `...PullRequestFields` needs after its query. */
export const pullRequestFragments: readonly string[] = [
  actorFragment,
  issueReferenceFragment,
  commitFragment,
  refFragment,
  pullRequestFragment,
];

/** Only a user has a name, so a reviewer of another kind is reported without one. */
const reviewAuthor = actor.extend({ name: z.string().nullable().default(null) });

const review = z.object({
  author: reviewAuthor.nullable(),
  authorAssociation,
  authorCanPushToRepository: z.boolean(),
  body: z.string(),
  bodyHTML: z.string(),
  bodyText: z.string(),
  commit: commit.nullable(),
  copilotCodeReviewEffort: z.enum(['LITE', 'BALANCED', 'MAX', 'ADAPTIVE']).nullable(),
  createdAt: z.string(),
  createdViaEmail: z.boolean(),
  fullDatabaseId: z.string().nullable(),
  id: z.string(),
  includesCreatedEdit: z.boolean(),
  isCopilotCodeReview: z.boolean(),
  isMinimized: z.boolean(),
  lastEditedAt: z.string().nullable(),
  minimizedReason: z.string().nullable(),
  publishedAt: z.string().nullable(),
  resourcePath: z.string(),
  state: z.enum(['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']),
  submittedAt: z.string().nullable(),
  updatedAt: z.string(),
  url: z.string(),
  viewerCanDelete: z.boolean(),
  viewerCanMinimize: z.boolean(),
  viewerCanReact: z.boolean(),
  viewerCanUnminimize: z.boolean(),
  viewerCanUpdate: z.boolean(),
  viewerCannotUpdateReasons: cannotUpdateReasons,
  viewerDidAuthor: z.boolean(),
});

const requestedTeam = z
  .object({
    __typename: z.literal('Team'),
    combinedSlug: z.string(),
    id: z.string(),
    resourcePath: z.string(),
    slug: z.string(),
    teamName: z.string(),
    url: z.string(),
  })
  .transform(({ teamName, ...team }) => ({ ...team, name: teamName }));

const readReviewerKinds = ['Bot', 'Mannequin', 'Team', 'User'];

const otherReviewer = z
  .object({ __typename: z.string() })
  .refine(({ __typename }) => !readReviewerKinds.includes(__typename));

const requestedReviewer = z.union([
  actor.extend({ __typename: z.literal('Bot') }),
  user.extend({ __typename: z.literal('Mannequin') }),
  requestedTeam,
  user.extend({ __typename: z.literal('User') }),
  otherReviewer,
]);

const reviewRequest = z.object({
  asCodeOwner: z.boolean(),
  databaseId: count.nullable(),
  id: z.string(),
  requestedReviewer: requestedReviewer.nullable(),
});

const baseRefEvent = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('BaseRefChangedEvent'),
    actor: actor.nullable(),
    createdAt: z.string(),
    currentRefName: z.string(),
    databaseId: count.nullable(),
    id: z.string(),
    previousRefName: z.string(),
  }),
  z.object({
    __typename: z.literal('BaseRefDeletedEvent'),
    actor: actor.nullable(),
    baseRefName: z.string().nullable(),
    createdAt: z.string(),
    id: z.string(),
  }),
  z.object({
    __typename: z.literal('BaseRefForcePushedEvent'),
    actor: actor.nullable(),
    afterCommit: commit.nullable(),
    beforeCommit: commit.nullable(),
    createdAt: z.string(),
    id: z.string(),
    ref: ref.nullable(),
  }),
]);

export const pullRequestSchema = z.object({
  activeLockReason: lockReason.nullable(),
  additions: count,
  author: actor.nullable(),
  authorAssociation,
  baseRef: ref.nullable(),
  baseRefName: z.string(),
  baseRefOid: z.string(),
  body: z.string(),
  bodyHTML: z.string(),
  bodyText: z.string(),
  canBeRebased: z.boolean(),
  changedFiles: count,
  checksResourcePath: z.string(),
  checksUrl: z.string(),
  closed: z.boolean(),
  closedAt: z.string().nullable(),
  closingIssuesReferences: completeConnection(issueReference),
  createdAt: z.string(),
  createdViaEmail: z.boolean(),
  deletions: count,
  fullDatabaseId: z.string().nullable(),
  headRef: ref.nullable(),
  headRefName: z.string(),
  headRefOid: z.string(),
  id: z.string(),
  includesCreatedEdit: z.boolean(),
  isArchived: z.boolean(),
  isCrossRepository: z.boolean(),
  isDraft: z.boolean(),
  isInMergeQueue: z.boolean(),
  isMergeQueueEnabled: z.boolean(),
  isReadByViewer: z.boolean().nullable(),
  labels: completeConnection(label),
  lastEditedAt: z.string().nullable(),
  locked: z.boolean(),
  maintainerCanModify: z.boolean(),
  mergeCommit: commit.nullable(),
  mergeStateStatus: z.enum([
    'DIRTY',
    'UNKNOWN',
    'BLOCKED',
    'BEHIND',
    'DRAFT',
    'UNSTABLE',
    'HAS_HOOKS',
    'CLEAN',
  ]),
  mergeable: z.enum(['MERGEABLE', 'CONFLICTING', 'UNKNOWN']),
  merged: z.boolean(),
  mergedAt: z.string().nullable(),
  mergedBy: actor.nullable(),
  number: count,
  permalink: z.string(),
  publishedAt: z.string().nullable(),
  resourcePath: z.string(),
  revertResourcePath: z.string(),
  revertUrl: z.string(),
  reviewDecision: z.enum(['CHANGES_REQUESTED', 'APPROVED', 'REVIEW_REQUIRED']).nullable(),
  reviewRequests: completeConnection(reviewRequest),
  reviews: completeConnection(review),
  state: pullRequestState,
  statusCheckRollup: statusCheckRollup.nullable(),
  timelineItems: completeConnection(baseRefEvent),
  title: z.string(),
  titleHTML: z.string(),
  totalCommentsCount: count.nullable(),
  updatedAt: z.string(),
  url: z.string(),
  viewerCanApplySuggestion: z.boolean(),
  viewerCanAssign: z.boolean(),
  viewerCanClose: z.boolean(),
  viewerCanDeleteHeadRef: z.boolean(),
  viewerCanDisableAgentMerge: z.boolean().nullable(),
  viewerCanDisableAutoMerge: z.boolean(),
  viewerCanEditFiles: z.boolean(),
  viewerCanEnableAgentMerge: z.boolean().nullable(),
  viewerCanEnableAutoMerge: z.boolean(),
  viewerCanLabel: z.boolean(),
  viewerCanMergeAsAdmin: z.boolean(),
  viewerCanReact: z.boolean(),
  viewerCanReopen: z.boolean(),
  viewerCanSeeAgentMerge: z.boolean().nullable(),
  viewerCanSubscribe: z.boolean(),
  viewerCanUpdate: z.boolean(),
  viewerCanUpdateBranch: z.boolean(),
  viewerCannotUpdateReasons: cannotUpdateReasons,
  viewerDidAuthor: z.boolean(),
  viewerMergeBodyText: z.string(),
  viewerMergeHeadlineText: z.string(),
  viewerSubscription: subscriptionState.nullable(),
});

/**
 * Field names and values follow GitHub's GraphQL `PullRequest` object. A connection is the complete
 * list of its nodes, and `timelineItems` holds the events that changed, deleted or force-pushed the
 * base branch. `statusCheckRollup` is `null` while the head commit has no check.
 */
export type PullRequest = z.infer<typeof pullRequestSchema>;
export type PullRequestReview = z.infer<typeof review>;
export type ReviewRequest = z.infer<typeof reviewRequest>;
export type RequestedReviewer = z.infer<typeof requestedReviewer>;
export type BaseRefEvent = z.infer<typeof baseRefEvent>;
