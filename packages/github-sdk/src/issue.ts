import { z } from 'zod';
import { completeConnection } from './connections.js';
import {
  actor,
  actorFragment,
  authorAssociation,
  cannotUpdateReasons,
  type IssueReference,
  issueReference,
  issueReferenceFragment,
  issueState,
  label,
  lockReason,
  type PullRequestReference,
  pullRequestReference,
  pullRequestReferenceFragment,
  subscriptionState,
  user,
} from './related-objects.js';
import { count } from './scalars.js';

const fieldValueAlias = (index: number) => `projectField${index}`;

const fieldValueCommonFields = `createdAt
    databaseId
    field {
      ... on ProjectV2FieldCommon {
        __typename
        dataType
        id
        name
      }
    }
    id
    updatedAt`;

const fieldValueFragment = `fragment ProjectItemFieldValueFields on ProjectV2ItemFieldValue {
  __typename
  ... on ProjectV2ItemFieldDateValue {
    ${fieldValueCommonFields}
    date
  }
  ... on ProjectV2ItemFieldIterationValue {
    ${fieldValueCommonFields}
    duration
    iterationId
    startDate
    title
    titleHTML
  }
  ... on ProjectV2ItemFieldNumberValue {
    ${fieldValueCommonFields}
    number
  }
  ... on ProjectV2ItemFieldSingleSelectValue {
    ${fieldValueCommonFields}
    color
    description
    descriptionHTML
    name
    nameHTML
    optionId
  }
  ... on ProjectV2ItemFieldTextValue {
    ${fieldValueCommonFields}
    text
  }
}`;

function fieldValueSelections(projectFields: readonly string[]): string {
  return projectFields
    .map(
      (_, index) => `
      ${fieldValueAlias(index)}: fieldValueByName(name: $${fieldValueAlias(index)}) {
        ...ProjectItemFieldValueFields
      }`
    )
    .join('');
}

/**
 * Selects every scalar and enum field of GitHub's `Issue` and the related objects an issue is read
 * with. No connection is nested in another, so a query costs one point per hundred connections.
 */
function issueFragment(projectFields: readonly string[]): string {
  return `fragment IssueFields on Issue {
  activeLockReason
  assignees(first: 100) {
    nodes {
      __typename
      avatarUrl
      id
      login
      name
      resourcePath
      url
    }
    pageInfo {
      hasNextPage
    }
  }
  author {
    ...ActorFields
  }
  authorAssociation
  blockedBy(first: 100) {
    nodes {
      ...IssueReferenceFields
    }
    pageInfo {
      hasNextPage
    }
  }
  body
  bodyHTML
  bodyResourcePath
  bodyText
  bodyUrl
  closed
  closedAt
  closedByPullRequestsReferences(first: 100, includeClosedPrs: true) {
    nodes {
      ...PullRequestReferenceFields
    }
    pageInfo {
      hasNextPage
    }
  }
  comments {
    totalCount
  }
  createdAt
  createdViaEmail
  databaseId
  fullDatabaseId
  id
  includesCreatedEdit
  isPinned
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
  number
  parent {
    ...IssueReferenceFields
  }
  projectItems(first: 100) {
    nodes {
      createdAt
      fullDatabaseId
      id
      isArchived
      project {
        closed
        id
        number
        owner {
          __typename
          id
          ... on Organization {
            login
          }
          ... on User {
            login
          }
        }
        title
        url
      }
      type
      updatedAt${fieldValueSelections(projectFields)}
    }
    pageInfo {
      hasNextPage
    }
  }
  publishedAt
  resourcePath
  state
  stateReason
  timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
    nodes {
      __typename
      ... on CrossReferencedEvent {
        actor {
          ...ActorFields
        }
        createdAt
        id
        isCrossRepository
        referencedAt
        resourcePath
        source {
          __typename
          ... on Issue {
            id
            issueState: state
            number
            title
            url
          }
          ... on PullRequest {
            id
            number
            pullRequestState: state
            title
            url
          }
        }
        url
        willCloseTarget
      }
    }
    pageInfo {
      hasNextPage
    }
  }
  title
  titleHTML
  trackedIssuesCount
  updatedAt
  url
  viewerCanAssign
  viewerCanClose
  viewerCanDelete
  viewerCanLabel
  viewerCanReact
  viewerCanReopen
  viewerCanSetFields
  viewerCanSetMilestone
  viewerCanSetStatus
  viewerCanSubscribe
  viewerCanType
  viewerCanUpdate
  viewerCanUpdateMetadata
  viewerCannotUpdateReasons
  viewerDidAuthor
  viewerSubscription
  viewerThreadSubscriptionFormAction
  viewerThreadSubscriptionStatus
}`;
}

/** The fragments an operation that selects `...IssueFields` needs after its query. */
export function issueFragments(projectFields: readonly string[]): readonly string[] {
  return [
    actorFragment,
    issueReferenceFragment,
    pullRequestReferenceFragment,
    issueFragment(projectFields),
    ...(projectFields.length > 0 ? [fieldValueFragment] : []),
  ];
}

/** Declares the variables `issueFragments` uses, to follow an operation's own declarations. */
export function projectFieldDeclarations(projectFields: readonly string[]): string {
  return projectFields.map((_, index) => `, $${fieldValueAlias(index)}: String!`).join('');
}

export function projectFieldVariables(projectFields: readonly string[]): Record<string, string> {
  return Object.fromEntries(projectFields.map((name, index) => [fieldValueAlias(index), name]));
}

/**
 * An issue and a pull request report different kinds of `state`, which one GraphQL selection can
 * hold only under two names.
 */
const crossReferenceSource = z
  .discriminatedUnion('__typename', [
    issueReference.omit({ state: true }).extend({ issueState: issueReference.shape.state }),
    pullRequestReference
      .omit({ state: true })
      .extend({ pullRequestState: pullRequestReference.shape.state }),
  ])
  .transform((source): IssueReference | PullRequestReference => {
    if (source.__typename === 'Issue') {
      const { issueState, ...issue } = source;
      return { ...issue, state: issueState };
    }
    const { pullRequestState, ...pullRequest } = source;
    return { ...pullRequest, state: pullRequestState };
  });

const crossReferencedEvent = z.object({
  __typename: z.literal('CrossReferencedEvent'),
  actor: actor.nullable(),
  createdAt: z.string(),
  id: z.string(),
  isCrossRepository: z.boolean(),
  referencedAt: z.string(),
  resourcePath: z.string(),
  source: crossReferenceSource,
  url: z.string(),
  willCloseTarget: z.boolean(),
});

const fieldValueCommon = {
  createdAt: z.string(),
  databaseId: count.nullable(),
  field: z.object({
    __typename: z.string(),
    dataType: z.enum([
      'ASSIGNEES',
      'LINKED_PULL_REQUESTS',
      'REVIEWERS',
      'LABELS',
      'MILESTONE',
      'REPOSITORY',
      'TITLE',
      'TEXT',
      'SINGLE_SELECT',
      'MULTI_SELECT',
      'NUMBER',
      'DATE',
      'ITERATION',
      'TRACKS',
      'TRACKED_BY',
      'ISSUE_TYPE',
      'PARENT_ISSUE',
      'SUB_ISSUES_PROGRESS',
      'CREATED',
      'UPDATED',
      'CLOSED',
    ]),
    id: z.string(),
    name: z.string(),
  }),
  id: z.string(),
  updatedAt: z.string(),
};

const readFieldValue = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('ProjectV2ItemFieldDateValue'),
    ...fieldValueCommon,
    date: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldIterationValue'),
    ...fieldValueCommon,
    duration: count,
    iterationId: z.string(),
    startDate: z.string(),
    title: z.string(),
    titleHTML: z.string(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldNumberValue'),
    ...fieldValueCommon,
    number: z.number().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldSingleSelectValue'),
    ...fieldValueCommon,
    color: z.enum(['GRAY', 'BLUE', 'GREEN', 'YELLOW', 'ORANGE', 'RED', 'PINK', 'PURPLE']),
    description: z.string().nullable(),
    descriptionHTML: z.string().nullable(),
    name: z.string().nullable(),
    nameHTML: z.string().nullable(),
    optionId: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldTextValue'),
    ...fieldValueCommon,
    text: z.string().nullable(),
  }),
]);

const readFieldValueKinds = new Set<unknown>(readFieldValue.optionsMap.keys());

/** A value of a kind whose contents the SDK does not read is reported by its kind alone. */
const otherFieldValue = z
  .object({ __typename: z.string() })
  .refine(({ __typename }) => !readFieldValueKinds.has(__typename));

const fieldValue = z.union([readFieldValue, otherFieldValue]).nullable();

const projectItemFields = z.object({
  createdAt: z.string(),
  fullDatabaseId: z.string().nullable(),
  id: z.string(),
  isArchived: z.boolean(),
  project: z.object({
    closed: z.boolean(),
    id: z.string(),
    number: count,
    owner: z.object({ __typename: z.string(), id: z.string(), login: z.string() }),
    title: z.string(),
    url: z.string(),
  }),
  type: z.enum(['ISSUE', 'PULL_REQUEST', 'DRAFT_ISSUE', 'REDACTED']),
  updatedAt: z.string(),
});

export type ProjectItemFieldValue = z.infer<typeof fieldValue>;

/** `fieldValues` holds each Project field the read named; `null` where the item has no value. */
export type ProjectItem = z.infer<typeof projectItemFields> & {
  readonly fieldValues: Readonly<Record<string, ProjectItemFieldValue>>;
};

function projectItemSchema(projectFields: readonly string[]) {
  return projectItemFields.passthrough().transform((answered, context): ProjectItem => {
    const fieldValues: Record<string, ProjectItemFieldValue> = {};
    projectFields.forEach((name, index) => {
      const alias = fieldValueAlias(index);
      const decoded = fieldValue.safeParse(answered[alias]);
      if (decoded.success) fieldValues[name] = decoded.data;
      else {
        for (const issue of decoded.error.issues) {
          context.addIssue({ ...issue, path: [alias, ...issue.path] });
        }
      }
    });
    return { ...projectItemFields.parse(answered), fieldValues };
  });
}

const scalarFields = {
  activeLockReason: lockReason.nullable(),
  authorAssociation,
  body: z.string(),
  bodyHTML: z.string(),
  bodyResourcePath: z.string(),
  bodyText: z.string(),
  bodyUrl: z.string(),
  closed: z.boolean(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  createdViaEmail: z.boolean(),
  databaseId: count.nullable(),
  fullDatabaseId: z.string().nullable(),
  id: z.string(),
  includesCreatedEdit: z.boolean(),
  isPinned: z.boolean().nullable(),
  isReadByViewer: z.boolean().nullable(),
  lastEditedAt: z.string().nullable(),
  locked: z.boolean(),
  number: count,
  publishedAt: z.string().nullable(),
  resourcePath: z.string(),
  state: issueState,
  stateReason: z.enum(['REOPENED', 'NOT_PLANNED', 'COMPLETED', 'DUPLICATE']).nullable(),
  title: z.string(),
  titleHTML: z.string(),
  trackedIssuesCount: count,
  updatedAt: z.string(),
  url: z.string(),
  viewerCanAssign: z.boolean(),
  viewerCanClose: z.boolean(),
  viewerCanDelete: z.boolean(),
  viewerCanLabel: z.boolean(),
  viewerCanReact: z.boolean(),
  viewerCanReopen: z.boolean(),
  viewerCanSetFields: z.boolean().nullable(),
  viewerCanSetMilestone: z.boolean(),
  viewerCanSetStatus: z.boolean(),
  viewerCanSubscribe: z.boolean(),
  viewerCanType: z.boolean().nullable(),
  viewerCanUpdate: z.boolean(),
  viewerCanUpdateMetadata: z.boolean().nullable(),
  viewerCannotUpdateReasons: cannotUpdateReasons,
  viewerDidAuthor: z.boolean(),
  viewerSubscription: subscriptionState.nullable(),
  viewerThreadSubscriptionFormAction: z.enum(['NONE', 'SUBSCRIBE', 'UNSUBSCRIBE']).nullable(),
  viewerThreadSubscriptionStatus: z
    .enum([
      'UNAVAILABLE',
      'DISABLED',
      'IGNORING_LIST',
      'SUBSCRIBED_TO_THREAD_EVENTS',
      'IGNORING_THREAD',
      'SUBSCRIBED_TO_LIST',
      'SUBSCRIBED_TO_THREAD_TYPE',
      'SUBSCRIBED_TO_THREAD',
      'NONE',
    ])
    .nullable(),
};

/** Decodes what `...IssueFields` selects, for a read that named these Project fields. */
export function issueSchema(projectFields: readonly string[]) {
  return z.object({
    ...scalarFields,
    assignees: completeConnection(user),
    author: actor.nullable(),
    blockedBy: completeConnection(issueReference),
    closedByPullRequestsReferences: completeConnection(pullRequestReference),
    comments: z.object({ totalCount: count }),
    labels: completeConnection(label),
    parent: issueReference.nullable(),
    projectItems: completeConnection(projectItemSchema(projectFields)),
    timelineItems: completeConnection(crossReferencedEvent),
  });
}

/**
 * Field names and values follow GitHub's GraphQL `Issue` object. A connection is the complete list
 * of its nodes, and `timelineItems` holds the issue's cross-reference events.
 */
export type Issue = z.infer<ReturnType<typeof issueSchema>>;
export type CrossReferencedEvent = z.infer<typeof crossReferencedEvent>;
