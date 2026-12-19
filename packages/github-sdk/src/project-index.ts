import { z } from 'zod';
import { connectionPage } from './connections.js';
import { issueState, pullRequestState } from './related-objects.js';
import { count } from './scalars.js';

type ContentKind = 'Issue' | 'PullRequest';

export const indexedContents: readonly ContentKind[] = ['Issue', 'PullRequest'];

const contentSelections: Readonly<Record<ContentKind, string>> = {
  Issue: `
            ... on Issue {
              issueState: state
              number
              updatedAt
              url
            }`,
  PullRequest: `
            ... on PullRequest {
              number
              pullRequestState: state
              updatedAt
              url
            }`,
};

/** Selects no connection beneath the items, so a page of a hundred items costs one point. */
export function projectIndexDocument(contents: readonly ContentKind[]): string {
  return `query ReadProjectIndex($owner: String!, $name: String!, $projectOwner: String!, $projectNumber: Int!, $first: Int!, $after: String, $query: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef {
      name
      target {
        oid
      }
    }
  }
  repositoryOwner(login: $projectOwner) {
    ... on ProjectV2Owner {
      projectV2(number: $projectNumber) {
        id
        items(first: $first, after: $after, query: $query) {
          totalCount
          nodes {
            content {
              __typename${[...new Set(contents)]
                .map((kind) => contentSelections[kind])
                .join('')
                .replaceAll('\n  ', '\n    ')}
            }
            id
            isArchived
            updatedAt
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
}`;
}

const contentFields = { number: count, updatedAt: z.string(), url: z.string() };

const issueContent = z
  .object({ __typename: z.literal('Issue'), issueState, ...contentFields })
  .transform(({ issueState: state, ...issue }) => ({ ...issue, state }));

const pullRequestContent = z
  .object({ __typename: z.literal('PullRequest'), pullRequestState, ...contentFields })
  .transform(({ pullRequestState: state, ...pullRequest }) => ({ ...pullRequest, state }));

function indexedItem(contents: readonly ContentKind[]) {
  const unread = z
    .object({ __typename: z.string() })
    .refine(({ __typename }) => !contents.some((kind) => kind === __typename));
  return z.object({
    content: z.union([issueContent, pullRequestContent, unread]).nullable(),
    id: z.string(),
    isArchived: z.boolean(),
    updatedAt: z.string(),
  });
}

const branch = z
  .object({ name: z.string(), target: z.object({ oid: z.string() }) })
  .transform(({ name, target }) => ({ name, oid: target.oid }));

export function projectIndexPage(contents: readonly ContentKind[]) {
  return z
    .object({
      repository: z.object({ defaultBranchRef: branch.nullable() }),
      repositoryOwner: z
        .object({
          projectV2: z.object({ id: z.string(), items: connectionPage(indexedItem(contents)) }),
        })
        .nullable(),
    })
    .transform(({ repository, repositoryOwner }) =>
      repositoryOwner === null
        ? null
        : {
            ...repositoryOwner.projectV2.items,
            projectId: repositoryOwner.projectV2.id,
            defaultBranch: repository.defaultBranchRef,
          }
    );
}

/**
 * An item of a Project with what tells whether its content changed. Content of a kind that was not
 * read has only its `__typename`, and content the token cannot see is `null`.
 */
export type IndexedProjectItem = z.infer<ReturnType<typeof indexedItem>>;
