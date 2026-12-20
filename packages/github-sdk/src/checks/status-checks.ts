import { z } from 'zod';
import { commit } from '../objects/related-objects.js';
import { count } from '../objects/scalars.js';
import { completeConnection } from '../transport/connections.js';

/**
 * Selects the rollup of a commit with every scalar and enum field of its check runs and status
 * contexts. It needs `CommitFields` defined after the query.
 */
export const statusCheckRollupSelection = `{
    commit {
      ...CommitFields
    }
    contexts(first: 100) {
      nodes {
        __typename
        ... on CheckRun {
          completedAt
          conclusion
          databaseId
          detailsUrl
          externalId
          id
          name
          permalink
          resourcePath
          startedAt
          status
          summary
          text
          title
          url
        }
        ... on StatusContext {
          avatarUrl
          context
          createdAt
          description
          id
          state
          targetUrl
          updatedAt
        }
      }
      pageInfo {
        hasNextPage
      }
    }
    id
    state
  }`;

const statusState = z.enum(['EXPECTED', 'ERROR', 'FAILURE', 'PENDING', 'SUCCESS']);

const checkRun = z.object({
  __typename: z.literal('CheckRun'),
  completedAt: z.string().nullable(),
  conclusion: z
    .enum([
      'ACTION_REQUIRED',
      'TIMED_OUT',
      'CANCELLED',
      'FAILURE',
      'SUCCESS',
      'NEUTRAL',
      'SKIPPED',
      'STARTUP_FAILURE',
      'STALE',
    ])
    .nullable(),
  databaseId: count.nullable(),
  detailsUrl: z.string().nullable(),
  externalId: z.string().nullable(),
  id: z.string(),
  name: z.string(),
  permalink: z.string(),
  resourcePath: z.string(),
  startedAt: z.string().nullable(),
  status: z.enum(['REQUESTED', 'QUEUED', 'IN_PROGRESS', 'COMPLETED', 'WAITING', 'PENDING']),
  summary: z.string().nullable(),
  text: z.string().nullable(),
  title: z.string().nullable(),
  url: z.string(),
});

const statusContext = z.object({
  __typename: z.literal('StatusContext'),
  avatarUrl: z.string().nullable(),
  context: z.string(),
  createdAt: z.string(),
  description: z.string().nullable(),
  id: z.string(),
  state: statusState,
  targetUrl: z.string().nullable(),
  updatedAt: z.string(),
});

export const statusCheckRollup = z.object({
  commit: commit.nullable(),
  contexts: completeConnection(z.discriminatedUnion('__typename', [checkRun, statusContext])),
  id: z.string(),
  state: statusState,
});

/**
 * Field names and values follow GitHub's GraphQL `StatusCheckRollup` object. `contexts` is the
 * complete list of the commit's check runs and status contexts.
 */
export type StatusCheckRollup = z.infer<typeof statusCheckRollup>;
export type CheckRun = z.infer<typeof checkRun>;
export type StatusContext = z.infer<typeof statusContext>;
