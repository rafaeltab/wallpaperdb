import { z } from 'zod';
import {
  actor,
  actorFragment,
  fragmentDefinitions,
  issueReference,
  pullRequestReference,
} from '../objects/related-objects.js';
import { count } from '../objects/scalars.js';
import { completeConnection, connectionPage } from '../transport/connections.js';
import {
  fieldValue,
  fieldValueFragment,
  projectFieldType,
  singleSelectColor,
} from './project-field-values.js';

const iterationSelection = `{
            duration
            id
            startDate
            title
            titleHTML
          }`;

const projectFragment = `fragment ProjectFields on ProjectV2 {
  closed
  closedAt
  createdAt
  creator {
    ...ActorFields
  }
  fields(first: 100) {
    nodes {
      __typename
      ... on ProjectV2FieldCommon {
        createdAt
        dataType
        databaseId
        id
        isIssueField
        name
        updatedAt
      }
      ... on ProjectV2IterationField {
        configuration {
          completedIterations ${iterationSelection}
          duration
          iterations ${iterationSelection}
          startDay
        }
      }
      ... on ProjectV2SingleSelectField {
        options {
          color
          description
          descriptionHTML
          id
          name
          nameHTML
        }
      }
    }
    pageInfo {
      hasNextPage
    }
  }
  fullDatabaseId
  id
  items {
    totalCount
  }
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
  public
  readme
  resourcePath
  shortDescription
  template
  title
  updatedAt
  url
  viewerCanClose
  viewerCanReopen
  viewerCanUpdate
}`;

/** A user and an organization both own Projects, and `repositoryOwner` finds either by login. */
export const readProjectDocument = `query ReadProject($owner: String!, $number: Int!) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        ...ProjectFields
      }
    }
  }
  rateLimit {
    cost
  }
}

${fragmentDefinitions([actorFragment, projectFragment])}`;

/**
 * An item is read with one connection, its field values, so a page of a hundred items costs what
 * a page of items without them costs: one point.
 */
const projectItemFragment = `fragment ProjectItemFields on ProjectV2Item {
  content {
    __typename
    ... on DraftIssue {
      body
      bodyHTML
      bodyText
      createdAt
      creator {
        ...ActorFields
      }
      id
      title
      updatedAt
    }
    ... on Issue {
      id
      issueState: state
      number
      repository {
        id
        nameWithOwner
      }
      title
      updatedAt
      url
    }
    ... on PullRequest {
      id
      number
      pullRequestState: state
      repository {
        id
        nameWithOwner
      }
      title
      updatedAt
      url
    }
  }
  createdAt
  creator {
    ...ActorFields
  }
  fieldValues(first: 100) {
    nodes {
      ...ProjectItemFieldValueFields
    }
    pageInfo {
      hasNextPage
    }
  }
  fullDatabaseId
  id
  isArchived
  type
  updatedAt
}`;

export const listProjectItemsDocument = `query ListProjectItems($owner: String!, $number: Int!, $first: Int!, $after: String, $query: String, $archivedStates: [ProjectV2ItemArchivedState!]) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        id
        items(first: $first, after: $after, query: $query, archivedStates: $archivedStates) {
          totalCount
          nodes {
            ...ProjectItemFields
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  }
  rateLimit {
    cost
  }
}

${fragmentDefinitions([actorFragment, projectItemFragment, fieldValueFragment])}`;

const fieldCommon = {
  createdAt: z.string(),
  dataType: projectFieldType,
  databaseId: count.nullable(),
  id: z.string(),
  isIssueField: z.boolean(),
  name: z.string(),
  updatedAt: z.string(),
};

const iteration = z.object({
  duration: count,
  id: z.string(),
  startDate: z.string(),
  title: z.string(),
  titleHTML: z.string(),
});

const describedField = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('ProjectV2IterationField'),
    ...fieldCommon,
    configuration: z.object({
      completedIterations: z.array(iteration),
      duration: count,
      iterations: z.array(iteration),
      startDay: count,
    }),
  }),
  z.object({
    __typename: z.literal('ProjectV2SingleSelectField'),
    ...fieldCommon,
    options: z.array(
      z.object({
        color: singleSelectColor,
        description: z.string(),
        descriptionHTML: z.string(),
        id: z.string(),
        name: z.string(),
        nameHTML: z.string(),
      })
    ),
  }),
]);

const describedFieldKinds = new Set<unknown>(describedField.optionsMap.keys());

const plainField = z
  .object({ __typename: z.string(), ...fieldCommon })
  .refine(({ __typename }) => !describedFieldKinds.has(__typename));

const projectField = z.union([describedField, plainField]);

const project = z.object({
  closed: z.boolean(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  creator: actor.nullable(),
  fields: completeConnection(projectField),
  fullDatabaseId: z.string().nullable(),
  id: z.string(),
  items: z.object({ totalCount: count }),
  number: count,
  owner: z.object({ __typename: z.string(), id: z.string(), login: z.string() }),
  public: z.boolean(),
  readme: z.string().nullable(),
  resourcePath: z.string(),
  shortDescription: z.string().nullable(),
  template: z.boolean(),
  title: z.string(),
  updatedAt: z.string(),
  url: z.string(),
  viewerCanClose: z.boolean(),
  viewerCanReopen: z.boolean(),
  viewerCanUpdate: z.boolean(),
});

export const missingOwner = 'missing-owner';
export const missingProject = 'missing-project';
/** What GitHub answers for a Project owner or a Project number it does not have. */
export type MissingProject = typeof missingOwner | typeof missingProject;

export function ownedProject<Owned>(
  owner: { readonly projectV2: Owned | null } | null
): Owned | MissingProject {
  if (owner === null) return missingOwner;
  return owner.projectV2 ?? missingProject;
}

export const readProjectData = z
  .object({ repositoryOwner: z.object({ projectV2: project.nullable() }).nullable() })
  .transform((data) => ownedProject(data.repositoryOwner));

const contentRepository = z.object({ id: z.string(), nameWithOwner: z.string() });

const draftIssue = z.object({
  __typename: z.literal('DraftIssue'),
  body: z.string(),
  bodyHTML: z.string(),
  bodyText: z.string(),
  createdAt: z.string(),
  creator: actor.nullable(),
  id: z.string(),
  title: z.string(),
  updatedAt: z.string(),
});

const issueContent = issueReference.extend({
  repository: contentRepository,
  updatedAt: z.string(),
});

const pullRequestContent = pullRequestReference.extend({
  repository: contentRepository,
  updatedAt: z.string(),
});

type ItemContent =
  | z.infer<typeof draftIssue>
  | z.infer<typeof issueContent>
  | z.infer<typeof pullRequestContent>;

/**
 * An issue and a pull request report different kinds of `state`, which one GraphQL selection can
 * hold only under two names.
 */
const itemContent = z
  .discriminatedUnion('__typename', [
    draftIssue,
    issueContent.omit({ state: true }).extend({ issueState: issueContent.shape.state }),
    pullRequestContent
      .omit({ state: true })
      .extend({ pullRequestState: pullRequestContent.shape.state }),
  ])
  .transform((content): ItemContent => {
    if (content.__typename === 'Issue') {
      const { issueState, ...issue } = content;
      return { ...issue, state: issueState };
    }
    if (content.__typename === 'PullRequest') {
      const { pullRequestState, ...pullRequest } = content;
      return { ...pullRequest, state: pullRequestState };
    }
    return content;
  });

const listedProjectItem = z.object({
  content: itemContent.nullable(),
  createdAt: z.string(),
  creator: actor.nullable(),
  fieldValues: completeConnection(fieldValue),
  fullDatabaseId: z.string().nullable(),
  id: z.string(),
  isArchived: z.boolean(),
  type: z.enum(['ISSUE', 'PULL_REQUEST', 'DRAFT_ISSUE', 'REDACTED']),
  updatedAt: z.string(),
});

export const projectItemPage = z
  .object({
    repositoryOwner: z
      .object({
        projectV2: z
          .object({ id: z.string(), items: connectionPage(listedProjectItem) })
          .nullable(),
      })
      .nullable(),
  })
  .transform(({ repositoryOwner }) => {
    const owned = ownedProject(repositoryOwner);
    return typeof owned === 'string' ? owned : { ...owned.items, projectId: owned.id };
  });

export type Project = z.infer<typeof project>;
export type ProjectField = z.infer<typeof projectField>;
export type ListedProjectItem = z.infer<typeof listedProjectItem>;
export type ProjectItemContent = ItemContent;
