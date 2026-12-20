import { z } from 'zod';
import {
  actorFragment,
  commit,
  commitFragment,
  fragmentDefinitions,
  subscriptionState,
  user,
} from '../objects/related-objects.js';
import { count } from '../objects/scalars.js';
import { completeConnection } from '../transport/connections.js';

/**
 * `tarballUrl` and `zipballUrl` are left out: for a private repository they carry a download
 * token.
 */
export const readBranchRefDocument = `query ReadBranchRef($owner: String!, $name: String!, $qualifiedName: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $qualifiedName) {
      id
      name
      prefix
      target {
        __typename
        ... on Commit {
          abbreviatedOid
          additions
          author {
            ...GitActorFields
          }
          authoredByCommitter
          authoredDate
          changedFilesIfAvailable
          commitResourcePath
          commitUrl
          committedDate
          committedViaWeb
          committer {
            ...GitActorFields
          }
          deletions
          id
          message
          messageBody
          messageBodyHTML
          messageHeadline
          messageHeadlineHTML
          oid
          parents(first: 100) {
            nodes {
              ...CommitFields
            }
            pageInfo {
              hasNextPage
            }
          }
          resourcePath
          signature {
            __typename
            email
            isValid
            payload
            signature
            signer {
              ...ActorFields
              name
            }
            state
            verifiedAt
            wasSignedByGitHub
          }
          treeResourcePath
          treeUrl
          url
          viewerCanSubscribe
          viewerSubscription
        }
      }
    }
  }
  rateLimit {
    cost
  }
}

fragment GitActorFields on GitActor {
  avatarUrl
  date
  email
  name
  user {
    ...ActorFields
    name
  }
}

${fragmentDefinitions([actorFragment, commitFragment])}`;

const gitActor = z.object({
  avatarUrl: z.string(),
  date: z.string().nullable(),
  email: z.string().nullable(),
  name: z.string().nullable(),
  user: user.nullable(),
});

const gitSignature = z.object({
  __typename: z.string(),
  email: z.string(),
  isValid: z.boolean(),
  payload: z.string(),
  signature: z.string(),
  signer: user.nullable(),
  state: z.enum([
    'VALID',
    'INVALID',
    'MALFORMED_SIG',
    'UNKNOWN_KEY',
    'BAD_EMAIL',
    'UNVERIFIED_EMAIL',
    'NO_USER',
    'UNKNOWN_SIG_TYPE',
    'UNSIGNED',
    'GPGVERIFY_UNAVAILABLE',
    'GPGVERIFY_ERROR',
    'NOT_SIGNING_KEY',
    'EXPIRED_KEY',
    'OCSP_PENDING',
    'OCSP_ERROR',
    'BAD_CERT',
    'OCSP_REVOKED',
  ]),
  verifiedAt: z.string().nullable(),
  wasSignedByGitHub: z.boolean(),
});

const commitDetails = z.object({
  __typename: z.literal('Commit'),
  abbreviatedOid: z.string(),
  additions: count,
  author: gitActor.nullable(),
  authoredByCommitter: z.boolean(),
  authoredDate: z.string(),
  changedFilesIfAvailable: count.nullable(),
  commitResourcePath: z.string(),
  commitUrl: z.string(),
  committedDate: z.string(),
  committedViaWeb: z.boolean(),
  committer: gitActor.nullable(),
  deletions: count,
  id: z.string(),
  message: z.string(),
  messageBody: z.string(),
  messageBodyHTML: z.string(),
  messageHeadline: z.string(),
  messageHeadlineHTML: z.string(),
  oid: z.string(),
  parents: completeConnection(commit),
  resourcePath: z.string(),
  signature: gitSignature.nullable(),
  treeResourcePath: z.string(),
  treeUrl: z.string(),
  url: z.string(),
  viewerCanSubscribe: z.boolean(),
  viewerSubscription: subscriptionState.nullable(),
});

const branchRef = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  target: commitDetails.nullable(),
});

/** `null` when the repository has no branch by the name. */
export const readBranchRefData = z
  .object({ repository: z.object({ ref: branchRef.nullable() }) })
  .transform((data) => data.repository.ref);

export type BranchRef = z.infer<typeof branchRef>;
export type CommitDetails = z.infer<typeof commitDetails>;
export type GitActor = z.infer<typeof gitActor>;
export type GitSignature = z.infer<typeof gitSignature>;
