import { z } from 'zod';
import type { GitHub, GitHubConfig } from './contract.js';
import { count } from './objects/scalars.js';
import { ownedProject } from './projects/project.js';
import { ofKnownProject, reportsMissingProject } from './projects/project-operations.js';
import type { Requests } from './transport/requests.js';

type AccessChecks = Pick<
  GitHub,
  'checkIssueAccess' | 'checkPullRequestAccess' | 'checkProjectAccess'
>;

// GitHub demands a token scope for every field a query names. These name only fields that need no
// more than access to the object itself, unlike the complete reads.
const checkIssueAccessDocument = `query CheckIssueAccess($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(first: 1) {
      nodes {
        number
      }
    }
  }
  rateLimit {
    cost
  }
}`;

const checkPullRequestAccessDocument = `query CheckPullRequestAccess($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 1) {
      nodes {
        number
      }
    }
  }
  rateLimit {
    cost
  }
}`;

const checkProjectAccessDocument = `query CheckProjectAccess($owner: String!, $number: Int!) {
  repositoryOwner(login: $owner) {
    ... on ProjectV2Owner {
      projectV2(number: $number) {
        items {
          totalCount
        }
        viewerCanUpdate
      }
    }
  }
  rateLimit {
    cost
  }
}`;

const listed = z.object({ nodes: z.array(z.object({ number: count })) });
const readable = () => ({ readable: true as const });
const issueAccess = z.object({ repository: z.object({ issues: listed }) }).transform(readable);
const pullRequestAccess = z
  .object({ repository: z.object({ pullRequests: listed }) })
  .transform(readable);
const projectAccess = z
  .object({
    repositoryOwner: z
      .object({
        projectV2: z
          .object({
            items: z.object({ totalCount: count }),
            viewerCanUpdate: z.boolean(),
          })
          .nullable(),
      })
      .nullable(),
  })
  .transform(({ repositoryOwner }) => {
    const owned = ownedProject(repositoryOwner);
    if (typeof owned === 'string') return owned;
    return { ...readable(), viewerCanUpdate: owned.viewerCanUpdate };
  });

export function accessChecks(requests: Requests, config: GitHubConfig): AccessChecks {
  const repository = { owner: config.owner, name: config.repository };
  const project = { owner: config.project.owner, number: config.project.number };
  return {
    checkIssueAccess: (options = {}) =>
      requests.graphql(checkIssueAccessDocument, repository, issueAccess, options),
    checkPullRequestAccess: (options = {}) =>
      requests.graphql(checkPullRequestAccessDocument, repository, pullRequestAccess, options),
    checkProjectAccess: async (options = {}) =>
      ofKnownProject(
        await requests.graphql(
          checkProjectAccessDocument,
          project,
          projectAccess,
          options,
          reportsMissingProject
        ),
        project
      ),
  };
}
