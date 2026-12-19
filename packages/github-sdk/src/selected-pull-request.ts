import { z } from 'zod';
import { completeConnection } from './connections.js';
import { selectFields } from './field-selection.js';
import {
  nestedPullRequestSelections,
  pullRequestSchema,
  review,
  sharedPullRequestFragments,
} from './pull-request.js';
import { user } from './related-objects.js';

/**
 * GitHub refuses every field of a team but its id to a token without `read:org`, so a requested
 * reviewer is described only when it is a user.
 */
const nestedSelections: Readonly<Record<string, string>> = {
  ...nestedPullRequestSelections,
  reviewRequests: `reviewRequests(first: 100) {
    nodes {
      requestedReviewer {
        __typename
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
  }`,
  reviews: `reviews(first: 100) {
    nodes {
      author {
        ...ActorFields
        ... on User {
          name
        }
      }
      commit {
        oid
      }
      state
      submittedAt
    }
    pageInfo {
      hasNextPage
    }
  }`,
  statusCheckRollup: `statusCheckRollup {
    commit {
      oid
    }
    contexts(first: 100) {
      nodes {
        __typename
        ... on CheckRun {
          completedAt
          conclusion
          detailsUrl
          id
          name
          startedAt
          status
        }
        ... on StatusContext {
          context
          id
          state
          targetUrl
        }
      }
      pageInfo {
        hasNextPage
      }
    }
    state
  }`,
};

const commitId = z.object({ oid: z.string() }).nullable();

const selectedReviewer = z.union([
  user.extend({ __typename: z.literal('User') }),
  z.object({ __typename: z.string() }).refine(({ __typename }) => __typename !== 'User'),
]);

const selectedCheck = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('CheckRun'),
    completedAt: z.string().nullable(),
    conclusion: z.string().nullable(),
    detailsUrl: z.string().nullable(),
    id: z.string(),
    name: z.string(),
    startedAt: z.string().nullable(),
    status: z.string(),
  }),
  z.object({
    __typename: z.literal('StatusContext'),
    context: z.string(),
    id: z.string(),
    state: z.string(),
    targetUrl: z.string().nullable(),
  }),
]);

export const selectedPullRequestSchema = pullRequestSchema.extend({
  reviewRequests: completeConnection(z.object({ requestedReviewer: selectedReviewer.nullable() })),
  reviews: completeConnection(
    z.object({
      author: review.shape.author,
      commit: commitId,
      state: review.shape.state,
      submittedAt: z.string().nullable(),
    })
  ),
  statusCheckRollup: z
    .object({ commit: commitId, contexts: completeConnection(selectedCheck), state: z.string() })
    .nullable(),
});

export const selectedPullRequestFragments = (fields: readonly string[]) =>
  selectFields(
    { name: 'PullRequestFields', type: 'PullRequest' },
    fields,
    nestedSelections,
    sharedPullRequestFragments
  );

/**
 * A pull request as a read of chosen fields reports it. Its reviews, review requests and status
 * checks hold less than those of a `PullRequest`, and check states are GitHub's own words, so a
 * state GitHub adds later does not fail the read.
 */
export type SelectedPullRequest = z.infer<typeof selectedPullRequestSchema>;
