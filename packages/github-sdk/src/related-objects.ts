import { z } from 'zod';
import { count } from './scalars.js';

export const actorFragment = `fragment ActorFields on Actor {
  __typename
  avatarUrl
  login
  resourcePath
  url
  ... on Node {
    id
  }
}`;

export const issueReferenceFragment = `fragment IssueReferenceFields on Issue {
  __typename
  id
  number
  state
  title
  url
}`;

export const pullRequestReferenceFragment = `fragment PullRequestReferenceFields on PullRequest {
  __typename
  id
  number
  state
  title
  url
}`;

export const commitFragment = `fragment CommitFields on Commit {
  abbreviatedOid
  commitResourcePath
  commitUrl
  id
  oid
}`;

export const refFragment = `fragment RefFields on Ref {
  id
  name
  prefix
  target {
    __typename
    abbreviatedOid
    commitResourcePath
    commitUrl
    id
    oid
  }
}`;

/** The fragment definitions that follow a document's query, each of them once. */
export function fragmentDefinitions(...fragments: readonly (readonly string[])[]): string {
  return [...new Set(fragments.flat())].join('\n\n');
}

export const actor = z.object({
  __typename: z.string(),
  avatarUrl: z.string(),
  id: z.string(),
  login: z.string(),
  resourcePath: z.string(),
  url: z.string(),
});

export const user = actor.extend({ name: z.string().nullable() });

export const issueState = z.enum(['OPEN', 'CLOSED']);

export const issueReference = z.object({
  __typename: z.literal('Issue'),
  id: z.string(),
  number: count,
  state: issueState,
  title: z.string(),
  url: z.string(),
});

export const pullRequestState = z.enum(['OPEN', 'CLOSED', 'MERGED']);

export const pullRequestReference = z.object({
  __typename: z.literal('PullRequest'),
  id: z.string(),
  number: count,
  state: pullRequestState,
  title: z.string(),
  url: z.string(),
});

export const label = z.object({
  color: z.string(),
  createdAt: z.string().nullable(),
  description: z.string().nullable(),
  id: z.string(),
  isDefault: z.boolean(),
  name: z.string(),
  resourcePath: z.string(),
  updatedAt: z.string().nullable(),
  url: z.string(),
});

export const commit = z.object({
  abbreviatedOid: z.string(),
  commitResourcePath: z.string(),
  commitUrl: z.string(),
  id: z.string(),
  oid: z.string(),
});

export const gitObject = commit.extend({ __typename: z.string() });

export const ref = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  target: gitObject.nullable(),
});

export const authorAssociation = z.enum([
  'MEMBER',
  'OWNER',
  'MANNEQUIN',
  'COLLABORATOR',
  'CONTRIBUTOR',
  'FIRST_TIME_CONTRIBUTOR',
  'FIRST_TIMER',
  'NONE',
]);

export const lockReason = z.enum(['OFF_TOPIC', 'TOO_HEATED', 'RESOLVED', 'SPAM']);

export const cannotUpdateReasons = z.array(
  z.enum([
    'ARCHIVED',
    'INSUFFICIENT_ACCESS',
    'LOCKED',
    'LOGIN_REQUIRED',
    'MAINTENANCE',
    'VERIFIED_EMAIL_REQUIRED',
    'DENIED',
  ])
);

export const subscriptionState = z.enum(['UNSUBSCRIBED', 'SUBSCRIBED', 'IGNORED']);

export type Actor = z.infer<typeof actor>;
export type User = z.infer<typeof user>;
export type Label = z.infer<typeof label>;
export type IssueReference = z.infer<typeof issueReference>;
export type PullRequestReference = z.infer<typeof pullRequestReference>;
export type Commit = z.infer<typeof commit>;
export type Ref = z.infer<typeof ref>;
