import { z } from 'zod';
import { user } from '../objects/related-objects.js';
import { completeConnection } from '../transport/connections.js';
import { selectFields } from '../transport/field-selection.js';
import {
  nestedPullRequestSelections,
  pullRequestSchema,
  review,
  sharedPullRequestFragments,
} from './pull-request.js';

/**
 * GitHub refuses every field of a team but its id to a token without `read:org`, so a requested
 * reviewer is described only when it is a user.
 */
const nestedSelections: Readonly<Record<string, string>> = {
  ...nestedPullRequestSelections,
  latestBaseRefEvents: `latestBaseRefEvents: timelineItems(
    last: 100
    itemTypes: [BASE_REF_CHANGED_EVENT, BASE_REF_DELETED_EVENT, BASE_REF_FORCE_PUSHED_EVENT]
  ) {
    nodes {
      __typename
      ... on BaseRefDeletedEvent {
        baseRefName
      }
      ... on BaseRefForcePushedEvent {
        beforeCommit {
          oid
        }
        ref {
          name
          prefix
        }
      }
    }
    pageInfo {
      hasPreviousPage
    }
  }`,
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

const selectedBaseRefEvent = z.discriminatedUnion('__typename', [
  z.object({ __typename: z.literal('BaseRefChangedEvent') }),
  z.object({ __typename: z.literal('BaseRefDeletedEvent'), baseRefName: z.string().nullable() }),
  z.object({
    __typename: z.literal('BaseRefForcePushedEvent'),
    beforeCommit: commitId,
    ref: z.object({ name: z.string(), prefix: z.string() }).nullable(),
  }),
]);

const latestBaseRefEvents = z
  .object({
    nodes: z.array(selectedBaseRefEvent.nullable()),
    pageInfo: z.object({ hasPreviousPage: z.boolean() }),
  })
  .transform(({ nodes, pageInfo }) => ({ events: nodes, hasEarlier: pageInfo.hasPreviousPage }));

export const selectedPullRequestSchema = pullRequestSchema.extend({
  latestBaseRefEvents,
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
 * state GitHub adds later does not fail the read. `latestBaseRefEvents` holds the last hundred
 * events that changed, deleted or force-pushed the base branch, oldest first, whatever their number.
 */
export type SelectedPullRequest = z.infer<typeof selectedPullRequestSchema>;
